export type TelemetrySubscriptionOptions = Readonly<{
  /** Exact community origins. Omit for all (except topics that require explicit
   * scoping); an empty list or non-array value observes nothing. */
  communities?: readonly string[];
}>;

/** Extensible map of telemetry topic names to their frozen event payloads.
 * Feature modules augment this interface with their own topic definitions so
 * topics stay decoupled and consumers get typed `subscribe(topic, listener)`. */
// biome-ignore lint/suspicious/noEmptyInterface: augmented by telemetry topic modules
export interface TelemetryTopics {}
