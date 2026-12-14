import { isTransientFailure } from "../../features/relay/errors";
import { retryRead } from "../../features/relay/read-retry";
import type { RelaySession } from "../../features/relay/session";
import {
  DOC_KIND,
  docKey,
  docTag,
  type DocAddress,
  type DocCard,
} from "./model";

type Entry = {
  address: DocAddress;
  listeners: Set<() => void>;
  head?: Pick<DocCard, "title" | "deleted" | "revision">;
  access: number;
  stop(): void;
};

const visibleTitle = (entry: Entry | undefined) =>
  entry?.head?.deleted ? undefined : entry?.head?.title;

/** Resolve mounted links in one background batch at a time, as the reader of
 * this workspace. Keep only the title and revision while a link is displayed. */
export function createDocLinkTitles(
  session: RelaySession,
  reconcile: (
    addresses: readonly DocAddress[],
    signal: AbortSignal,
  ) => Promise<readonly DocCard[]>,
  lifetime: AbortSignal,
) {
  const entries = new Map<string, Entry>();
  const pending = new Set<Entry>();
  let running = false;

  function publish(entry: Entry, doc: DocCard | undefined) {
    const before = visibleTitle(entry);
    if (doc) {
      const { title, deleted, revision } = doc;
      entry.head = { title, deleted, revision };
    } else delete entry.head;
    if (before !== visibleTitle(entry)) {
      for (const listener of entry.listeners) listener();
    }
  }

  async function flush() {
    try {
      while (pending.size && !lifetime.aborted) {
        const batch = [...pending].slice(0, 32).map((entry) => {
          pending.delete(entry);
          return { entry, access: entry.access, key: docKey(entry.address) };
        });
        const docs = await retryRead(
          (signal) => {
            const addresses = batch
              .filter(({ entry, key }) => entries.get(key) === entry)
              .map(({ entry }) => entry.address);
            return addresses.length
              ? reconcile(addresses, signal)
              : Promise.resolve([]);
          },
          lifetime,
          // Roster discovery can retire a read while this link is still visible.
          (error) =>
            (error instanceof DOMException && error.name === "AbortError") ||
            isTransientFailure(error),
        ).catch(() => []);
        if (lifetime.aborted) return;
        const heads = new Map(docs.map((doc) => [docKey(doc), doc]));
        for (const { entry, access, key } of batch) {
          if (entries.get(key) !== entry) continue;
          const head = heads.get(key);
          if (entry.access === access) publish(entry, head);
          // Discovery may have admitted an initially unknown channel after a
          // revocation check. Read again under the current access state.
          else if (head && session.channels.get?.(entry.address.channel))
            refresh(entry);
        }
      }
    } finally {
      running = false;
    }
  }

  function refresh(entry: Entry) {
    if (lifetime.aborted || entries.get(docKey(entry.address)) !== entry)
      return;
    pending.add(entry);
    if (running) return;
    running = true;
    queueMicrotask(() => void flush());
  }

  return {
    title: (address: DocAddress) => visibleTitle(entries.get(docKey(address))),
    watch(address: DocAddress, notify: () => void) {
      const key = docKey(address);
      let entry = entries.get(key);
      if (!entry) {
        const next: Entry = {
          address,
          listeners: new Set(),
          access: 0,
          stop: () => {},
        };
        entries.set(key, next);
        entry = next;
        next.stop = session.artifacts.follow(
          [address.channel],
          (events) => {
            if (
              events.some(
                (event) =>
                  event.kind !== DOC_KIND ||
                  (event.id !== next.head?.revision &&
                    docTag(event, "d") === address.id &&
                    docTag(event, "h") === address.channel),
              )
            )
              refresh(next);
          },
          () => {
            // An access change can arrive while the earlier read is in flight.
            next.access++;
            publish(next, undefined);
          },
        );
        refresh(next);
      }
      const watched = entry;
      watched.listeners.add(notify);
      return () => {
        watched.listeners.delete(notify);
        if (watched.listeners.size) return;
        entries.delete(key);
        pending.delete(watched);
        watched.stop();
      };
    },
  };
}
