import { agentAudience } from "./audience";
import { isTransientFailure } from "./errors";
import type { RelayEvent } from "./events";

export const CHANNEL_ACTIVITY_KINDS = [9, 40002, 40008, 45001, 45003] as const;
const CHANNEL_BATCH = 128;
export type ChannelActivityReader = (
  channelIds: readonly string[],
  signal: AbortSignal,
) => Promise<readonly RelayEvent[]>;

const channelOf = (event: RelayEvent) => {
  const channels = event.tags.filter(([name]) => name === "h");
  return channels.length === 1 ? channels[0]?.[1] : undefined;
};

/** One roster-scoped activity projection. Authoritative reads may clear unchanged
 * values; verified live activity can only advance them. Agents-audience
 * messages are quiet, as in unread state, so they never advance a value. */
export function createChannelActivity(
  read: ChannelActivityReader | undefined,
  notify = (listener: () => void) => listener(),
) {
  let values = new Map<string, number | null>();
  let generation = 0;
  let revision = 0;
  let closed = false;
  let status: "idle" | "loading" | "ready" | "error" | "unavailable" = read
    ? "idle"
    : "unavailable";
  /** The last failure can clear without anyone acting; see isTransientFailure. */
  let transient = false;
  let active: AbortController | undefined;
  const listeners = new Set<() => void>();
  const settled = new Set<() => void>();
  const publish = (liveOnly = false) => {
    revision++;
    for (const listener of listeners) notify(listener);
    if (!liveOnly) for (const listener of settled) notify(listener);
  };
  const mergeLive = (events: readonly RelayEvent[]) => {
    if (closed) return;
    let changed = false;
    for (const event of events) {
      if (
        !CHANNEL_ACTIVITY_KINDS.includes(event.kind as never) ||
        agentAudience(event)
      )
        continue;
      const channelId = channelOf(event);
      if (!channelId || event.created_at <= (values.get(channelId) ?? -1))
        continue;
      values.set(channelId, event.created_at);
      changed = true;
    }
    if (changed) publish(true);
  };
  return {
    status: () => status,
    transient: () => status === "error" && transient,
    last: (channelId: string) => values.get(channelId) ?? undefined,
    known: (channelId: string) => values.has(channelId),
    revision: () => revision,
    subscribe(listener: () => void) {
      if (closed) return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** `subscribe` without the times live messages advance. */
    subscribeSettled(listener: () => void) {
      if (closed) return () => {};
      settled.add(listener);
      return () => settled.delete(listener);
    },
    accept: mergeLive,
    async refresh(input: readonly string[]) {
      if (closed || !read) return;
      const ids = [...new Set(input)];
      const atStart = new Map(values);
      const epoch = ++generation;
      active?.abort();
      const controller = new AbortController();
      active = controller;
      status = "loading";
      publish();
      const refreshed = new Map<string, number>();
      /** Newest read event is agents-only; the read can't see the activity behind it. */
      const quiet = new Set<string>();
      const merge = (channelIds: readonly string[]) => {
        const next = new Map(values);
        for (const id of channelIds) {
          const displayed = values.get(id) ?? undefined;
          const started = atStart.get(id) ?? undefined;
          const result = refreshed.get(id);
          const changedDuringRead = displayed !== started;
          // An agents-only read keeps any known value, including absence.
          if (
            quiet.has(id)
              ? values.has(id)
              : displayed !== undefined &&
                (result !== undefined ? displayed > result : changedDuringRead)
          )
            continue;
          // Retain authoritative absence through later refreshes and failures.
          next.set(id, result ?? null);
        }
        return next;
      };
      let offset = 0;
      try {
        for (; offset < ids.length; offset += CHANNEL_BATCH) {
          const batch = ids.slice(offset, offset + CHANNEL_BATCH);
          const events = await read(
            batch,
            AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
          );
          if (closed || epoch !== generation) return;
          for (const event of events) {
            const channelId = channelOf(event);
            if (
              channelId &&
              batch.includes(channelId) &&
              CHANNEL_ACTIVITY_KINDS.includes(event.kind as never) &&
              event.created_at > (refreshed.get(channelId) ?? -1)
            ) {
              refreshed.set(channelId, event.created_at);
              if (agentAudience(event)) quiet.add(channelId);
              else quiet.delete(channelId);
            }
          }
        }
      } catch (error) {
        if (closed || controller.signal.aborted || epoch !== generation) return;
        // Batches that landed before the failure still apply.
        values = merge(ids.slice(0, offset));
        status = "error";
        transient = isTransientFailure(error);
        publish();
        throw error;
      } finally {
        if (active === controller) active = undefined;
      }
      if (closed || epoch !== generation) return;
      const wanted = new Set(ids);
      const next = merge(ids);
      for (const id of next.keys()) if (!wanted.has(id)) next.delete(id);
      status = "ready";
      values = next;
      publish();
    },
    cancel() {
      generation++;
      active?.abort();
      active = undefined;
      if (status === "loading" || status === "error") {
        status = "idle";
        publish();
      }
    },
    /** Access loss fences reads and drops only channels no longer readable;
     * the others keep their values, so Recent sections keep their order. */
    retain(readable: (channelId: string) => boolean) {
      if (closed) return;
      generation++;
      active?.abort();
      active = undefined;
      const next = new Map([...values].filter(([id]) => readable(id)));
      const nextStatus = status === "loading" ? "idle" : status;
      if (next.size === values.size && nextStatus === status) return;
      values = next;
      status = nextStatus;
      publish();
    },
    clear() {
      if (closed) return;
      generation++;
      active?.abort();
      active = undefined;
      const emptyStatus = read ? "idle" : "unavailable";
      if (!values.size && status === emptyStatus) return;
      status = emptyStatus;
      values = new Map();
      publish();
    },
    dispose() {
      closed = true;
      generation++;
      active?.abort();
      active = undefined;
      values.clear();
      listeners.clear();
      settled.clear();
    },
  };
}
