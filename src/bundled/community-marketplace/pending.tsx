import type { Context } from "@deepseek-ai/cordis";
import {
  approveSubmission,
  declineSubmission,
  type Store,
  type StoreSession,
  type Submission,
  storeOf,
  submissions,
} from "../../plugins/community-store";
import { npub, type relayOf, shortKey } from "./community";

type Relay = ReturnType<typeof relayOf>;
type Waiting = Readonly<{
  session: StoreSession;
  store: Store;
  items: readonly Submission[];
}>;

/**
 * Plugins sent to this community's store that nobody has decided on. The
 * store's keeper sees every one and can take it in or turn it down; anyone
 * else sees their own.
 */
export function createPending(ctx: Context, relay: Relay) {
  const { useCallback, useEffect, useState } = ctx.react;

  return function Pending({
    access,
    onApproved,
  }: {
    access: string;
    onApproved(): void;
  }) {
    const [waiting, setWaiting] = useState<Waiting | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
    const [failure, setFailure] = useState<string | null>(null);
    const load = useCallback(async (signal: AbortSignal) => {
      const snapshot = relay?.snapshot();
      const session = snapshot?.session as StoreSession | undefined;
      if (snapshot?.status !== "ready" || !session?.pluginStore) return null;
      const store = await storeOf(session, signal);
      return store
        ? { session, store, items: await submissions(session, store, signal) }
        : null;
    }, []);
    useEffect(() => {
      setWaiting(null);
      if (!access) return;
      const controller = new AbortController();
      load(controller.signal).then(
        (next) => {
          if (!controller.signal.aborted) setWaiting(next);
        },
        () => {},
      );
      return () => controller.abort();
    }, [access, load]);
    if (!waiting?.items.length) return null;
    const { session, store, items } = waiting;
    const keeper = !!session.viewer && store.keepers.includes(session.viewer);
    const decide = async (item: Submission, approve: boolean) => {
      setBusy(item.event);
      setFailure(null);
      const signal = new AbortController().signal;
      try {
        await (approve ? approveSubmission : declineSubmission)(
          session,
          store,
          item,
          signal,
        );
        setWaiting({
          session,
          store,
          items: items.filter((other) => other.event !== item.event),
        });
        if (approve) onApproved();
      } catch (error) {
        setFailure(
          error instanceof Error && error.message
            ? error.message
            : "That didn't work. Try again.",
        );
      } finally {
        setBusy(null);
      }
    };
    return (
      <>
        <h2 className="bm-section-title">Waiting for approval</h2>
        {failure ? (
          <p className="bm-note bm-warning" role="alert">
            {failure}
          </p>
        ) : null}
        <ul className="bm-pending">
          {items.map((item) => (
            <li key={item.event} className="bm-pending-item">
              <div className="bm-pending-text">
                <span className="bm-card-name">{item.name}</span>
                {item.description ? (
                  <span className="bm-card-tagline">{item.description}</span>
                ) : null}
                <span className="bm-note">
                  {item.plugin}
                  {item.author === session.viewer
                    ? " · sent by you"
                    : ` · sent by ${shortKey(npub(item.author))}`}
                </span>
                {keeper ? (
                  <details className="bm-note">
                    <summary>What it asks for</summary>
                    <pre className="bm-pending-manifest">{item.manifest}</pre>
                  </details>
                ) : null}
              </div>
              <div className="bm-actions">
                {keeper || item.author === session.viewer ? (
                  <button
                    type="button"
                    className="bm-button"
                    data-variant="quiet"
                    disabled={busy !== null}
                    onClick={() => void decide(item, false)}
                  >
                    {keeper ? "Decline" : "Withdraw"}
                  </button>
                ) : null}
                {keeper ? (
                  <button
                    type="button"
                    className="bm-button"
                    disabled={busy !== null}
                    onClick={() => void decide(item, true)}
                  >
                    {busy === item.event ? "Working…" : "Approve"}
                  </button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      </>
    );
  };
}
