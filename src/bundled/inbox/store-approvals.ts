import type { RelaySession } from "../../features/relay/session";
import {
  approveSubmission,
  declineSubmission,
  type Store,
  type Submission,
  storeActivity,
  storeOf,
  submissions,
} from "../../plugins/community-store";

export type StoreApprovals = Readonly<{
  store?: Store;
  items: readonly Submission[];
}>;

const none: StoreApprovals = Object.freeze({ items: [] });

/**
 * Plugins sent to the community's store that wait on this person's decision.
 * Only the store's keeper has any. It follows the store while something
 * listens, and reads again when the window regains focus.
 */
function createStoreApprovals(session: RelaySession) {
  let snapshot = none;
  let stop: (() => void) | undefined;
  const listeners = new Set<() => void>();
  const set = (next: StoreApprovals) => {
    snapshot = next;
    for (const listener of listeners) listener();
  };
  const start = () => {
    const controller = new AbortController();
    const { signal } = controller;
    let view: ReturnType<RelaySession["observe"]> | undefined;
    let store: Store | undefined;
    let opening = false;
    let run = 0;
    const load = async (from: Store) => {
      const mine = ++run;
      try {
        const items = await submissions(session, from, signal);
        if (!signal.aborted && mine === run) set({ store: from, items });
      } catch {
        // Keeps what it showed; the next change or focus reads again.
      }
    };
    const open = async () => {
      const viewer = session.viewer;
      if (opening || !viewer || !session.pluginStore) return;
      opening = true;
      try {
        const found = await storeOf(session, signal);
        if (signal.aborted || !found?.keepers.includes(viewer)) return;
        store = found;
        view = session.observe(storeActivity(found));
        view.subscribe(() => void load(found));
        void view.refresh();
        await load(found);
      } catch {
        // Offline or not ready: focus tries again.
      } finally {
        opening = false;
      }
    };
    const refresh = () => {
      if (!store) return void open();
      void view?.refresh();
      void load(store);
    };
    window.addEventListener("focus", refresh);
    void open();
    return () => {
      controller.abort();
      window.removeEventListener("focus", refresh);
      view?.dispose();
    };
  };
  return {
    snapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      stop ??= start();
      return () => {
        listeners.delete(listener);
        if (listeners.size) return;
        stop?.();
        stop = undefined;
        snapshot = none;
      };
    },
    /** Takes a waiting plugin into the store, or turns it down. */
    async decide(item: Submission, approve: boolean) {
      const { store } = snapshot;
      if (!store) return;
      await (approve ? approveSubmission : declineSubmission)(
        session,
        store,
        item,
        new AbortController().signal,
      );
      set({
        store,
        items: snapshot.items.filter((other) => other.event !== item.event),
      });
    },
  };
}

const feeds = new WeakMap<
  RelaySession,
  ReturnType<typeof createStoreApprovals>
>();

/** One shared feed a session, so the badge and the page agree. */
export function storeApprovals(session: RelaySession) {
  let feed = feeds.get(session);
  if (!feed) {
    feed = createStoreApprovals(session);
    feeds.set(session, feed);
  }
  return feed;
}
