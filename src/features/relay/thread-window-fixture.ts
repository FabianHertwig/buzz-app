import type { ReadFilter, RelayEvent } from "./events.ts";
import { threadReference } from "./thread-reference.ts";

const ROW_KINDS = [9, 40002, 45001, 45003];
// Mirrors the relay's WINDOW_AUX_KINDS and WINDOW_AUX_DELETE_KINDS
// (buzz-relay api/bridge.rs). Thread summaries (39005) need their own read.
const AUX_KINDS = [5, 7, 9005, 40003];
const AUX_DELETE_KINDS = [5, 9005];

export type ThreadWindowSelection = Readonly<{
  channelId: string;
  rootId: string;
  rows: RelayEvent[];
  aux: RelayEvent[];
  cursor: { created_at: number; id: string } | null;
}>;

/** Selects one signed-window page (rows, 2-hop aux, next cursor) from held
 * fixture events, returning undefined when the root is not a row in the channel. */
export function selectThreadWindow(
  filter: ReadFilter,
  events: readonly RelayEvent[],
  auxEvents: readonly RelayEvent[] = events,
): ThreadWindowSelection | undefined {
  const channelId = filter["#h"]?.[0] ?? "";
  const rootId = filter["#e"]?.[0] ?? "";
  const limit = filter.limit ?? 50;
  const kinds = filter.kinds ?? [];
  const held = [...new Map(events.map((event) => [event.id, event])).values()];
  const inChannel = (event: RelayEvent, allowed: readonly number[]) =>
    allowed.includes(event.kind) &&
    event.tags.some(([key, value]) => key === "h" && value === channelId);
  if (!held.some((event) => event.id === rootId && inChannel(event, ROW_KINDS)))
    return undefined;
  const replies = held
    .filter(
      (event) =>
        inChannel(event, kinds) &&
        event.id !== rootId &&
        threadReference(event)?.rootId === rootId &&
        (filter.until === undefined ||
          event.created_at < filter.until ||
          (event.created_at === filter.until &&
            event.id > (filter.before_id ?? ""))),
    )
    .sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1));
  const rows = replies.slice(0, limit);
  const last = rows.at(-1);
  const aux: RelayEvent[] = [];
  if (filter.include_aux) {
    const auxPool =
      auxEvents === events
        ? held
        : [...new Map(auxEvents.map((event) => [event.id, event])).values()];
    let targets = new Set([rootId, ...rows.map((event) => event.id)]);
    for (const allowed of [AUX_KINDS, AUX_DELETE_KINDS]) {
      const hop = auxPool.filter(
        (event) =>
          allowed.includes(event.kind) &&
          !aux.includes(event) &&
          event.tags.some(
            ([name, value]) => name === "e" && !!value && targets.has(value),
          ),
      );
      aux.push(...hop);
      targets = new Set(hop.map((event) => event.id));
    }
  }
  return {
    channelId,
    rootId,
    rows,
    aux,
    cursor:
      replies.length > rows.length && last
        ? { created_at: last.created_at, id: last.id }
        : null,
  };
}
