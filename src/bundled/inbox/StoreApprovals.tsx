import { useState, useSyncExternalStore } from "react";
import type { RelaySession } from "../../features/relay/session";
import type { Submission } from "../../plugins/community-store";
import { Button } from "../../shared/design-system/ui/Button";
import { formatPublicKey } from "../../shared/identity/public-key";
import { relativeTimestamp } from "../../shared/relative-timestamp";
import styles from "./Inbox.module.css";
import { storeApprovals } from "./store-approvals";

/** Plugins waiting on this person's decision, answered where they are read. */
export function StoreApprovals({ session }: { session: RelaySession }) {
  const feed = storeApprovals(session);
  const { items } = useSyncExternalStore(feed.subscribe, feed.snapshot);
  const profiles = useSyncExternalStore(
    session.profiles.subscribe,
    session.profiles.snapshot,
    session.profiles.snapshot,
  );
  const [busy, setBusy] = useState<string>();
  const [failure, setFailure] = useState<string>();
  if (!items.length) return null;
  const decide = async (item: Submission, approve: boolean) => {
    setBusy(item.event);
    setFailure(undefined);
    try {
      await feed.decide(item, approve);
    } catch (error) {
      setFailure(
        error instanceof Error && error.message
          ? error.message
          : "That didn't work. Try again.",
      );
    } finally {
      setBusy(undefined);
    }
  };
  return (
    <ul className={styles.approvals} aria-label="Plugins waiting for approval">
      {items.map((item) => (
        <li key={item.event} className={styles.approval}>
          <div className={styles.approvalText}>
            <span className={styles.approvalHeading}>
              <strong>
                {profiles.get(item.author)?.name ??
                  formatPublicKey(item.author) ??
                  "Someone"}
              </strong>{" "}
              sent {item.name} to the plugin store
              <span className={styles.approvalTime}>
                {relativeTimestamp(item.createdAt)}
              </span>
            </span>
            {item.description ? (
              <span className={styles.approvalNote}>{item.description}</span>
            ) : null}
            <details className={styles.approvalNote}>
              <summary>What it asks for</summary>
              <pre className={styles.approvalManifest}>{item.manifest}</pre>
            </details>
          </div>
          <div className={styles.approvalActions}>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy !== undefined}
              onClick={() => void decide(item, false)}
            >
              Decline
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={busy !== undefined}
              onClick={() => void decide(item, true)}
            >
              {busy === item.event ? "Working…" : "Approve"}
            </Button>
          </div>
        </li>
      ))}
      {failure ? (
        <li className={styles.approvalNote} role="alert">
          {failure}
        </li>
      ) : null}
    </ul>
  );
}
