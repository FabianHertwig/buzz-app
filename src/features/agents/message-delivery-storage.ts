import { openArtifactDatabase } from "../artifact-storage/database";
import type { MessageDeliveryRow } from "./message-delivery";

type Key = MessageDeliveryRow["key"];
type DueEntry = { operation: Key };
type DueIndex = "due" | "address-due";
type Address = Pick<
  MessageDeliveryRow["route"],
  "channel" | "root" | "replyTo"
>;
type Registration = { route: Address; expiresAt: number };
// Plugin collections always use a JSON tuple as their name. Stable clears
// all artifact metadata for the removed scope, including this host journal.
const collection = "host:agent-messages";
const MAX_PENDING = 64;
const DRAIN_BATCH = 4;
const MAX_ADDRESS_RECOVERIES = 16;
const ADDRESS_RECOVERY_MS = 2 * 60_000;

const operationKey = ([scope, ...operation]: Key): [
  string,
  string,
  string[],
] => [scope, collection, ["operation", ...operation]];
const addressKey = (scope: string, { channel, root, replyTo }: Address) => [
  scope,
  collection,
  ["address", channel, root ?? "", replyTo ?? ""],
];
const registrationKey = (
  scope: string,
  { channel, root, replyTo }: Address,
) => [
  scope,
  collection,
  ["address-recovery", channel, root ?? "", replyTo ?? ""],
];
const registrationRange = (scope: string) =>
  IDBKeyRange.bound(
    [scope, collection, ["address-recovery"]],
    [scope, collection, ["address-recovery", []]],
  );

function saveAddress(store: IDBObjectStore, scope: string, route: Address) {
  store.put({
    scope,
    collection,
    key: addressKey(scope, route)[2],
    value: true,
  });
  store.delete(registrationKey(scope, route));
}
// Stable can read queued receipts but must not drain messages without proof.
const dueKey = ({
  key: [, ...operation],
  retryAt,
  receipt,
}: MessageDeliveryRow) => [
  receipt.waitingForAddress ? "address-due" : "due",
  retryAt ?? 0,
  ...operation,
];
const dueRange = (
  scope: string,
  index: DueIndex,
  now = Number.MAX_SAFE_INTEGER,
) =>
  IDBKeyRange.bound(
    [scope, collection, [index]],
    [scope, collection, [index, now, []]],
  );

function saveRow(
  store: IDBObjectStore,
  row: MessageDeliveryRow,
  previous: MessageDeliveryRow | undefined,
) {
  const [scope, , key] = operationKey(row.key);
  store.put({ scope, collection, key, value: row });
  if (previous?.pending) store.delete([scope, collection, dueKey(previous)]);
  if (row.pending)
    store.put({ scope, collection, key: dueKey(row), operation: row.key });
  if (
    row.pending &&
    row.route.root &&
    !row.receipt.waitingForAddress &&
    (!previous || previous.receipt.waitingForAddress)
  )
    saveAddress(store, scope, row.route);
}

function admitPending(
  store: IDBObjectStore,
  row: MessageDeliveryRow,
  finish: (row: MessageDeliveryRow) => void,
  fail: (error: unknown) => void,
) {
  const ready = store.count(dueRange(row.partition, "due"));
  const waiting = store.count(dueRange(row.partition, "address-due"));
  waiting.onsuccess = () => {
    if (ready.result + waiting.result >= MAX_PENDING)
      return fail(new Error("The caller-signed message queue is full"));
    saveRow(store, row, undefined);
    finish(row);
  };
}

function readDueRows(
  store: IDBObjectStore,
  scope: string,
  now: number,
  finish: (rows: MessageDeliveryRow[]) => void,
  fail: (error: unknown) => void,
) {
  const ready = store.getAll(dueRange(scope, "due", now), DRAIN_BATCH);
  const waiting = store.getAll(
    dueRange(scope, "address-due", now),
    DRAIN_BATCH,
  );
  waiting.onsuccess = () => {
    const rows: MessageDeliveryRow[] = [];
    const due: DueEntry[] = [...ready.result, ...waiting.result];
    for (const { operation } of due) {
      const read = store.get(operationKey(operation));
      read.onsuccess = () => {
        if (!read.result)
          return fail(new Error("Message journal is missing a pending row"));
        rows.push(read.result.value);
      };
    }
    finish(rows);
  };
}

function messageTransactions(factory: IDBFactory) {
  let opening: Promise<IDBDatabase> | undefined;
  function database() {
    if (!opening) {
      const attempt = openArtifactDatabase(factory).then((db) => {
        db.onversionchange = () => {
          opening = undefined;
          db.close();
        };
        return db;
      });
      opening = attempt;
      void attempt.catch(() => {
        if (opening === attempt) opening = undefined;
      });
    }
    return opening;
  }

  return async function transaction<T>(
    mode: IDBTransactionMode,
    run: (
      store: IDBObjectStore,
      finish: (result: T) => void,
      fail: (error: unknown) => void,
    ) => void,
  ): Promise<T> {
    const db = await database();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("metadata", mode, { durability: "strict" });
      let result: T;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () =>
        reject(tx.error ?? new Error("Message journal write aborted"));
      run(
        tx.objectStore("metadata"),
        (value) => {
          result = value;
        },
        (error) => {
          tx.abort();
          reject(error);
        },
      );
    });
  };
}

function agentMessageStorage(factory: IDBFactory) {
  const transaction = messageTransactions(factory);
  return {
    hasAddress: (scope: string, route: Address) =>
      transaction<boolean>("readonly", (store, finish) => {
        const request = store.get(addressKey(scope, route));
        request.onsuccess = () => finish(request.result?.value === true);
      }),
    registerAddress: (
      scope: string,
      route: Address,
      verified: boolean,
      current: () => boolean,
    ) =>
      transaction<"registered" | "needs-recovery" | "unavailable">(
        "readwrite",
        (store, finish) => {
          if (!current()) return finish("unavailable");
          if (verified) {
            saveAddress(store, scope, route);
            return finish("registered");
          }
          const saved = store.get(addressKey(scope, route));
          saved.onsuccess = () => {
            if (!current()) return finish("unavailable");
            if (saved.result?.value === true) return finish("registered");
            const pending = store.getAll(
              registrationRange(scope),
              MAX_ADDRESS_RECOVERIES,
            );
            pending.onsuccess = () => {
              if (!current()) return finish("unavailable");
              const now = Date.now();
              const key = registrationKey(scope, route);
              let count = 0;
              for (const { value } of pending.result as {
                value: Registration;
              }[]) {
                if (value.expiresAt <= now) {
                  store.delete(registrationKey(scope, value.route));
                  continue;
                }
                if (factory.cmp(key, registrationKey(scope, value.route)) === 0)
                  return finish("needs-recovery");
                count++;
              }
              if (count >= MAX_ADDRESS_RECOVERIES) return finish("unavailable");
              store.put({
                scope,
                collection,
                key: key[2],
                value: { route, expiresAt: now + ADDRESS_RECOVERY_MS },
              });
              finish("needs-recovery");
            };
          };
        },
      ),
    addressRecoveries: (scope: string) =>
      transaction<Registration[]>("readonly", (store, finish) => {
        const request = store.getAll(
          registrationRange(scope),
          MAX_ADDRESS_RECOVERIES,
        );
        request.onsuccess = () =>
          finish(request.result.map(({ value }) => value));
      }),
    settleAddressRecovery: (
      scope: string,
      { route, expiresAt }: Registration,
      verified: boolean,
      current: () => boolean,
    ) =>
      transaction<void>("readwrite", (store) => {
        const key = registrationKey(scope, route);
        const request = store.get(key);
        request.onsuccess = () => {
          if (!current() || request.result?.value?.expiresAt !== expiresAt)
            return;
          if (verified && expiresAt > Date.now())
            saveAddress(store, scope, route);
          else store.delete(key);
        };
      }),
    get: (key: Key) =>
      transaction<MessageDeliveryRow | undefined>(
        "readonly",
        (store, finish) => {
          const request = store.get(operationKey(key));
          request.onsuccess = () => finish(request.result?.value);
        },
      ),
    change: (
      key: Key,
      update: (
        row: MessageDeliveryRow | undefined,
      ) => MessageDeliveryRow | undefined,
    ) =>
      transaction<MessageDeliveryRow | undefined>(
        "readwrite",
        (store, finish, fail) => {
          const request = store.get(operationKey(key));
          request.onsuccess = () => {
            try {
              const previous: MessageDeliveryRow | undefined =
                request.result?.value;
              const next = update(previous);
              if (!next || next === previous) return finish(next);
              if (next.pending && !previous)
                return admitPending(store, next, finish, fail);
              saveRow(store, next, previous);
              finish(next);
            } catch (error) {
              fail(error);
            }
          };
        },
      ),
    due: (scope: string, now: number) =>
      transaction<MessageDeliveryRow[]>("readonly", (store, finish, fail) =>
        readDueRows(store, scope, now, finish, fail),
      ),
  };
}

type Journal = ReturnType<typeof agentMessageStorage>;
let journal: Journal | undefined;
const storage = () => (journal ??= agentMessageStorage(indexedDB));
export const messageJournal = (): Pick<
  Journal,
  "hasAddress" | "get" | "change" | "due"
> => storage();
export const messageAddressRegistrations = (): Pick<
  Journal,
  "registerAddress" | "addressRecoveries" | "settleAddressRecovery"
> => storage();
