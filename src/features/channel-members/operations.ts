import type { MemberAdditionIntent } from "./members";
import type { Delivery, LocalEvents } from "../relay/outbox";
import { isMigrationSource } from "../relay/migration";

type Addition = Readonly<{
  channelId: string;
  pubkey: string;
  pending: boolean;
  confirmed: boolean;
  error?: string;
}>;

const differentRole =
  "This member is already being added with another role. Wait for it to finish, then try again.";
const migrationConcurrency = 4;

/** Session-owned continuation and recovery; closing a view never cancels intent. */
export function createMemberAdditions(
  signal: AbortSignal,
  add: (
    channelId: string,
    pubkey: string,
    intent: MemberAdditionIntent,
  ) => Promise<void>,
  receipts?: LocalEvents,
  /** Adds several people at once; returns who the roster then shows. */
  addAtOnce?: (
    channelId: string,
    pubkeys: readonly string[],
    intents: ReadonlyMap<string, MemberAdditionIntent>,
  ) => Promise<ReadonlySet<string>>,
) {
  let snapshot: readonly Addition[] = [];
  const listeners = new Set<() => void>();
  const pending = new Map<string, Promise<void>>();
  const intents = new Map<string, MemberAdditionIntent>();
  const waitingMigrations: { start(): void; cancel(): void }[] = [];
  let activeMigrations = 0;
  function runAddition(
    intent: MemberAdditionIntent,
    run: () => Promise<void>,
  ): Promise<void> {
    // Keep room in Outbox through confirmation and receipt retirement. A
    // foreground Retry owns an existing receipt and can proceed independently.
    if (
      intent.migration === undefined ||
      intent.retry ||
      intent.batchReceipt !== undefined
    )
      return run();
    signal.throwIfAborted();
    return new Promise<void>((resolve, reject) => {
      const start = () => {
        activeMigrations++;
        void Promise.resolve()
          .then(() => {
            signal.throwIfAborted();
            return run();
          })
          .then(resolve, reject)
          .finally(() => {
            activeMigrations--;
            waitingMigrations.shift()?.start();
          });
      };
      if (activeMigrations < migrationConcurrency) start();
      else
        waitingMigrations.push({ start, cancel: () => reject(signal.reason) });
    });
  }
  type BatchMember = {
    intent: MemberAdditionIntent;
    resolve(): void;
    reject(error: unknown): void;
  };
  /** Only same-turn additions for the same channel and source share a batch. */
  const batches = new Map<string, Map<string, BatchMember>>();
  function batch(
    channelId: string,
    pubkey: string,
    intent: MemberAdditionIntent,
  ) {
    const key = JSON.stringify([
      channelId,
      intent.migration,
      intent.batchReceipt,
    ]);
    const people = batches.get(key) ?? new Map<string, BatchMember>();
    if (!batches.has(key)) {
      batches.set(key, people);
      void Promise.resolve()
        .then(() => {
          batches.delete(key);
          return runAddition(intent, async () => {
            signal.throwIfAborted();
            const intents = new Map(
              [...people].map(([pubkey, member]) => [pubkey, member.intent]),
            );
            const attempt =
              people.size > 1
                ? addAtOnce?.(channelId, [...people.keys()], intents)
                : undefined;
            const shown = await (intent.migration === undefined
              ? attempt?.catch(() => undefined)
              : attempt);
            // The batch can still own a receipt while single-person fallbacks
            // run. Keep its admission slot until those receipts are settled.
            await Promise.all(
              [...people].map(async ([pubkey, member]) => {
                try {
                  signal.throwIfAborted();
                  if (shown?.has(pubkey)) member.intent.confirmed = true;
                  else await add(channelId, pubkey, member.intent);
                  member.resolve();
                } catch (error) {
                  member.reject(error);
                }
              }),
            );
          });
        })
        .catch((error: unknown) => {
          for (const member of people.values()) member.reject(error);
        });
    }
    return new Promise<void>((resolve, reject) => {
      people.set(pubkey, { intent, resolve, reject });
    });
  }
  const stopReceipts = trackMemberAdditionReceipts(receipts, () =>
    intents.values(),
  );
  function publish(next: readonly Addition[]) {
    snapshot = next;
    for (const listener of listeners) listener();
  }
  signal.addEventListener(
    "abort",
    () => {
      for (const migration of waitingMigrations.splice(0)) migration.cancel();
      stopReceipts?.();
      intents.clear();
      publish([]);
      listeners.clear();
    },
    { once: true },
  );
  return Object.freeze({
    snapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    add(
      channelId: string,
      pubkey: string,
      options: {
        role?: "guest";
        retry?: true;
        /** Source label for an imported membership write. */
        migration?: string | undefined;
        /** Outbox receipt that owns a migration batch retry. */
        batchReceipt?: string | undefined;
      } = {},
    ): Promise<void> {
      if (signal.aborted)
        return Promise.reject(new Error("The community connection closed."));
      const { migration, batchReceipt } = options;
      if (migration !== undefined && !isMigrationSource(migration))
        return Promise.reject(new Error("Use a nonempty migration source."));
      const key = JSON.stringify([channelId, pubkey]);
      const existing = pending.get(key);
      // An addition under way keeps the role it asked for; another role
      // waits for it rather than joining it or racing it with a second write.
      if (existing) {
        if (intents.get(key)?.role !== options.role)
          return Promise.reject(new Error(differentRole));
        if (
          intents.get(key)?.retry !== options.retry ||
          intents.get(key)?.migration !== migration ||
          intents.get(key)?.batchReceipt !== batchReceipt
        )
          return Promise.reject(
            new Error(
              "A member operation is already running. Wait for it to finish, then try again.",
            ),
          );
        return existing;
      }
      const matches = (item: Addition) =>
        item.channelId === channelId && item.pubkey === pubkey;
      const previous = snapshot.find(matches);
      const intent = intents.get(key) ?? {};
      intents.set(key, intent);
      if (options.role) intent.role = options.role;
      else delete intent.role;
      if (options.retry) intent.retry = true;
      else delete intent.retry;
      intent.migration = migration;
      intent.batchReceipt = batchReceipt;
      let confirmed = previous?.confirmed ?? false;
      // Retry only finishes an existing receipt, so it never joins a batch.
      const batchAddition =
        confirmed || options.retry || !addAtOnce
          ? undefined
          : batch(channelId, pubkey, intent);
      const update = (item?: Addition) => {
        if (!signal.aborted)
          publish([
            ...snapshot.filter((value) => !matches(value)),
            ...(item ? [item] : []),
          ]);
      };
      const operation = Promise.resolve()
        .then(async () => {
          if (!confirmed) {
            if (batchAddition) await batchAddition;
            else {
              signal.throwIfAborted();
              await runAddition(intent, () => add(channelId, pubkey, intent));
            }
            confirmed = true;
          }
          signal.throwIfAborted();
          update();
        })
        .catch((error: unknown) => {
          update({
            channelId,
            pubkey,
            pending: false,
            confirmed,
            error:
              error instanceof Error
                ? error.message
                : "Could not add this member. Try again.",
          });
          throw error;
        })
        .finally(() => {
          pending.delete(key);
        });
      pending.set(key, operation);
      update({ channelId, pubkey, pending: true, confirmed });
      return operation;
    },
  });
}

/** Only observed failed receipts can become explicit dismissals. Missing accepted
 * or unknown evidence must never authorize a replacement membership write. */
export function trackMemberAdditionReceipts(
  receipts: LocalEvents | undefined,
  intents: () => Iterable<MemberAdditionIntent>,
) {
  const deliveries = new WeakMap<MemberAdditionIntent, Delivery>();
  return receipts?.subscribe(() => {
    const current = new Map(
      receipts.snapshot().map((item) => [item.event.id, item.delivery]),
    );
    for (const intent of intents()) {
      if (!intent.id) continue;
      const delivery = current.get(intent.id);
      // Failed outstanding records are removed only by durable explicit dismissal.
      // Completed echoes can be evicted, so their absence never permits a new send.
      if (
        !delivery &&
        !intent.confirmed &&
        deliveries.get(intent) === "failed"
      ) {
        deliveries.delete(intent);
        intent.dismissed = true;
      } else if (delivery) deliveries.set(intent, delivery);
    }
  });
}
