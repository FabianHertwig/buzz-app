import { openArtifactDatabase } from "../artifact-storage/database";
import type { MessageDeliveryRow } from "./message-delivery";

type Key = MessageDeliveryRow["key"];
type DueEntry = { operation: Key };
type DueIndex = "due" | "address-due";
// Plugin collections always use a JSON tuple as their name. Stable clears
// all artifact metadata for the removed scope, including this host journal.
const collection = "host:agent-messages";
const MAX_PENDING = 64;
const DRAIN_BATCH = 4;

const operationKey = ([scope, ...operation]: Key): [
  string,
  string,
  string[],
] => [scope, collection, ["operation", ...operation]];
const addressKey = (
  scope: string,
  { channel, root, replyTo }: MessageDeliveryRow["route"],
) => [scope, collection, ["address", channel, root ?? "", replyTo ?? ""]];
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
    store.put({
      scope,
      collection,
      key: addressKey(scope, row.route)[2],
      value: true,
    });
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
    hasAddress: (scope: string, route: MessageDeliveryRow["route"]) =>
      transaction<boolean>("readonly", (store, finish) => {
        const request = store.get(addressKey(scope, route));
        request.onsuccess = () => finish(request.result?.value === true);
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

let journal: ReturnType<typeof agentMessageStorage> | undefined;
export const messageJournal = () =>
  (journal ??= agentMessageStorage(indexedDB));
