import type { OpenTarget } from "../../../features/navigation/targets";
import type { NotificationInput } from "../../../features/notifications/service";
import { connectionLabel, connectionStatus } from "./status";
import type { ConnectionsStore } from "./store";

export const RECHECK_MS = 60 * 60 * 1000;

function readShown(storage: Storage, key: string): Set<string> {
  try {
    const value: unknown = JSON.parse(storage.getItem(key) ?? "[]");
    return new Set(
      Array.isArray(value)
        ? value.filter((v): v is string => typeof v === "string")
        : [],
    );
  } catch {
    return new Set();
  }
}

/** A short, stable stand-in for an account subject inside a source key. */
function digest(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

/** Alerts once when a connection ends, per account and across restarts. An
 * alert counts as shown once the host accepts it, as the host's own alerts
 * do; one it refuses (a notification gate, say) is offered again at the next
 * check. An accepted alert is dropped if the account changes before it shows.
 * With notifications off, the expired row in Settings still says so. Re-reads
 * hourly while the app runs. */
export function startConnectionAlerts({
  store,
  account,
  submit,
  target,
  storage = localStorage,
  now = Date.now,
}: {
  store: Pick<ConnectionsStore, "snapshot" | "subscribe" | "revalidate">;
  /** The signed-in account's subject, which scopes what was shown. */
  account(): string | undefined;
  submit(input: NotificationInput): Promise<boolean>;
  target: OpenTarget;
  storage?: Storage;
  now?: () => number;
}) {
  const pending = new Set<string>();
  const check = () => {
    const { connections } = store.snapshot();
    const subject = account();
    if (!connections || !subject) return;
    const key = `builderlab:connection-alerts:${subject}`;
    const at = now();
    const due = new Map<string, NotificationInput>();
    for (const connection of connections) {
      const status = connectionStatus(connection, at);
      if (status.kind === "connected") continue;
      // An end is one event whether the service still lists its time or has
      // dropped the sign-in.
      const shownKey = `${connection.name}:expired`;
      due.set(shownKey, {
        sourceKey: `${digest(subject)}:${shownKey}`,
        target,
        eligible: () => account() === subject,
        title: `${connectionLabel(connection.name)} connection expired`,
        body: "Reconnect it so your agents can keep using it.",
      });
    }
    // Keys no longer due are forgotten, so the same state later alerts again.
    const save = (shown: Set<string>) => {
      try {
        storage.setItem(
          key,
          JSON.stringify([...shown].filter((k) => due.has(k))),
        );
      } catch {
        /* Storage full or unavailable: alerts may repeat next launch. */
      }
    };
    const shown = readShown(storage, key);
    save(shown);
    for (const [shownKey, input] of due) {
      if (shown.has(shownKey) || pending.has(input.sourceKey)) continue;
      pending.add(input.sourceKey);
      void submit(input)
        .then((accepted) => {
          if (!accepted) return;
          const latest = readShown(storage, key);
          latest.add(shownKey);
          save(latest);
        })
        .catch(() => {})
        .finally(() => pending.delete(input.sourceKey));
    }
  };
  const stop = store.subscribe(check);
  check();
  const timer = setInterval(() => void store.revalidate(), RECHECK_MS);
  return () => {
    clearInterval(timer);
    stop();
  };
}
