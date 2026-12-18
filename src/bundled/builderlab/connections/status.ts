import type { Connection } from "./client";

const DAY_MS = 86_400_000;
/** How early a connection's coming end is mentioned beside it. */
export const EXPIRY_NOTE_WITHIN_MS = 7 * DAY_MS;

/** Only an ended connection asks for action: the account's connections page
 * signs in again only once one has ended, so an end still to come is a note. */
export type ConnectionStatus =
  | { kind: "connected"; note?: string }
  | { kind: "expired" };

export function connectionStatus(
  connection: Connection,
  now: number,
): ConnectionStatus {
  const { expiresAt } = connection;
  if (connection.expired || (expiresAt !== undefined && expiresAt <= now))
    return { kind: "expired" };
  if (expiresAt === undefined || expiresAt - now > EXPIRY_NOTE_WITHIN_MS)
    return { kind: "connected" };
  const days = Math.floor((expiresAt - now) / DAY_MS);
  return {
    kind: "connected",
    note:
      days === 0
        ? "expires today"
        : days === 1
          ? "expires tomorrow"
          : `expires in ${days} days`,
  };
}

/** Expired first, then by name. */
export function sortConnections(
  connections: readonly Connection[],
  now: number,
): Connection[] {
  const rank = (c: Connection) =>
    connectionStatus(c, now).kind === "expired" ? 0 : 1;
  return [...connections].sort(
    (a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name),
  );
}

/** The service reports only extension names, such as `google-calendar`. */
export function connectionLabel(name: string): string {
  return name
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

/** The account's connections page, where a connection signs in again. */
export function connectionsPage(apiRoot: string, name?: string): string {
  const url = new URL("/connections", new URL(apiRoot).origin);
  if (name) url.searchParams.set("connection", name);
  return url.href;
}
