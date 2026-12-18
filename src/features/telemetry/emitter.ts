import type {
  TelemetrySubscriptionOptions,
  TelemetryTopics,
} from "./events.ts";

type Entry<T> = {
  active: boolean;
  listener: (event: T) => void;
  communities?: ReadonlySet<string>;
};

export type TelemetryCaptureOptions = Readonly<{
  /** Require an explicit `communities` allowlist on the subscription. */
  requireCommunities?: boolean;
}>;

const accepts = (
  entry: { communities?: ReadonlySet<string> },
  community?: string,
  options?: TelemetryCaptureOptions,
) => {
  if (entry.communities) {
    return community !== undefined && entry.communities.has(community);
  }
  return !options?.requireCommunities;
};

export function normalizeCommunities(
  options?: TelemetrySubscriptionOptions,
): ReadonlySet<string> | undefined {
  if (
    options == null ||
    (typeof options !== "object" && typeof options !== "function") ||
    !("communities" in options)
  ) {
    return undefined;
  }
  const raw = options.communities;
  return new Set(
    Array.isArray(raw)
      ? raw.filter((value): value is string => typeof value === "string")
      : [],
  );
}

export function createTelemetryEmitter<
  Topics extends object = TelemetryTopics,
>() {
  const topics = new Map<string, Set<Entry<unknown>>>();
  const revisions = new Map<string, number>();

  const entriesFor = (topic: string) => {
    let set = topics.get(topic);
    if (!set) {
      set = new Set();
      topics.set(topic, set);
    }
    return set;
  };

  const bump = (topic: string) => {
    revisions.set(topic, (revisions.get(topic) ?? 0) + 1);
  };

  return {
    hasListeners<K extends Extract<keyof Topics, string>>(
      topic: K,
      community?: string,
      options?: TelemetryCaptureOptions,
    ) {
      const entries = topics.get(topic);
      if (!entries?.size) return false;
      if (community === undefined && !options?.requireCommunities) return true;
      for (const entry of entries) {
        if (accepts(entry, community, options)) return true;
      }
      return false;
    },
    revision<K extends Extract<keyof Topics, string>>(topic: K) {
      return revisions.get(topic) ?? 0;
    },
    subscribe<K extends Extract<keyof Topics, string>>(
      topic: K,
      listener: (event: Topics[K]) => void,
      options?: TelemetrySubscriptionOptions,
    ) {
      const entries = entriesFor(topic);
      const communities = normalizeCommunities(options);
      const entry: Entry<unknown> = {
        active: true,
        listener: listener as (event: unknown) => void,
        ...(communities ? { communities } : {}),
      };
      entries.add(entry);
      bump(topic);
      return () => {
        if (!entry.active) return;
        entry.active = false;
        entries.delete(entry);
        if (!entries.size) topics.delete(topic);
        bump(topic);
      };
    },
    /** Snapshot identities, not callbacks alone: disposed/replaced consumers
     * cannot receive late events from in-flight work. */
    capture<K extends Extract<keyof Topics, string>>(
      topic: K,
      community?: string,
      options?: TelemetryCaptureOptions,
    ) {
      const entries = topics.get(topic);
      if (!entries?.size) return;
      const captured = [...entries].filter((entry) =>
        accepts(entry, community, options),
      );
      if (!captured.length) return;
      return (payload: Topics[K]) => {
        if (!captured.some((entry) => entry.active)) return;
        Object.freeze(payload);
        for (const entry of captured) {
          if (!entry.active) continue;
          try {
            const result: unknown = entry.listener(payload);
            if (
              result != null &&
              (typeof result === "object" || typeof result === "function") &&
              typeof (result as PromiseLike<unknown>).then === "function"
            ) {
              void Promise.resolve(result).catch(() => {
                /* Telemetry must not break the operation. */
              });
            }
          } catch {
            /* Telemetry must not break the operation. */
          }
        }
      };
    },
  };
}

export type TelemetryEmitter<Topics extends object = TelemetryTopics> =
  ReturnType<typeof createTelemetryEmitter<Topics>>;

export const telemetryEmitter = createTelemetryEmitter();
