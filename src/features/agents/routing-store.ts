// What the agent's routing tools and its controller do with routing records
// (NIP-AP "Routing"). A routing record is an Attention record of its own
// schema, so it is read from the same set and written through the same change
// as the agent's attention is. `applyRouting` is the one rule for what a
// change to one record makes of an agent's record. Diagnostics, which
// telemetry turns on, are here too.
import type { AttentionObject } from "./attention";
import {
  FUNCTION_LIMIT,
  label,
  ROUTE_LIMIT,
  RoutingError,
  slugKind,
  valueProblem,
  wakeProblem,
  type RoutingEntry,
  type RoutingKind,
  type RoutingSet,
  type RoutingValue,
} from "./routing-records";
import type { AgentRecord } from "./store";

export { RoutingError };

/** What a change did. */
export type RoutingWrite = Readonly<{
  /** A revision was published. */
  changed: boolean;
  /** The record before the change, when it was live and readable. */
  before: RoutingEntry | undefined;
  /** The head published, or undefined for a removal or no change. */
  head: string | undefined;
}>;

/** What a change makes of the record it is given: a value to save, `null` to
 * remove it, `undefined` to leave it as it is. `current` is absent when there
 * is no record, or one this app can't use, whose `problem` is then given.
 * `context` is the agent's Attention as it is when the change is decided. */
export type RoutingChange = (
  current: RoutingEntry | undefined,
  problem?: string,
  context?: Readonly<{ attention: Readonly<Record<string, AttentionObject>> }>,
) => RoutingValue | null | undefined;

export type RoutingUpdateOptions = Readonly<{
  /** Read it again and decide again when another write lands first, up to
   * five times. Only for a change that decides from the record it is given.
   * Without it a conflict fails the change (Writing attention, step 5). */
  retry?: true;
  /** Throws once the caller no longer may act as the agent; run when the
   * change is decided, as an Attention write's is. */
  check?: () => void;
}>;

export type RoutingStore = Readonly<{
  /** The agent's routing records, as its Attention shows them. */
  read(): Promise<RoutingSet>;
  /** Changes one record over the head it read. Rejects with the Attention
   * change's `conflict` AttentionError when another write landed first. */
  update(
    slug: string,
    change: RoutingChange,
    options?: RoutingUpdateOptions,
  ): Promise<RoutingWrite>;
}>;

/** How many times a change that decides from the record is read and made
 * again after a conflict. */
export const CONFLICT_RETRIES = 5;

const LIMITS: Record<RoutingKind, number> = {
  route: ROUTE_LIMIT,
  function: FUNCTION_LIMIT,
  settings: 1,
};

/** `record` with one routing record changed by `change`, and what that did.
 * A record the app skipped can't be read or checked, so nothing here writes
 * over it or removes it: its owner's removal does (NIP-AP "Writing
 * attention"). One it read and checked, whose route only doesn't fit its wake,
 * its writer may change or remove. */
export function applyRouting(
  record: AgentRecord,
  slug: string,
  change: RoutingChange,
  now = Math.floor(Date.now() / 1000),
): Readonly<{ record: AgentRecord; write: RoutingWrite }> {
  const kind = slugKind(slug);
  if (!kind) throw new RoutingError("invalid", `${slug} is not a routing slug`);
  const row = record.skipped?.[slug];
  const unreadable = row?.routing && !row.repairable ? row.problem : undefined;
  const before: RoutingEntry | undefined =
    row?.routing && row.repairable
      ? {
          slug,
          value: row.value as RoutingValue,
          head: "",
          signer: "",
          modifiedAt: row.modifiedAt,
        }
      : record.routing?.[slug];
  const next = change(before, unreadable, { attention: record.attention });
  const unchanged = {
    record,
    write: { changed: false, before, head: undefined },
  };
  if (next === undefined) return unchanged;
  if (next === null && !before && !row) return unchanged;
  if (unreadable !== undefined)
    throw new RoutingError(
      "invalid",
      `${slug} is not applied (${unreadable}). Only the agent's owner can remove it, with Remove on the agent's Attention tab${kind === "function" ? "; or save the function under another id" : ""}`,
    );
  if (next !== null) {
    const invalid = valueProblem(slug, next);
    if (invalid) throw new RoutingError("invalid", `${slug}: ${invalid}`);
    const timers = new Set(
      Object.values(record.attention)
        .filter(({ value }) => value.type === "timer")
        .map((object) => object.slug),
    );
    const unfit = wakeProblem(slug, next, timers);
    if (unfit) throw new RoutingError("invalid", `${slug}: ${unfit}`);
    // A group's limit counts the records it holds, valid or only unfit.
    const held = [
      ...Object.keys(record.routing ?? {}),
      ...Object.values(record.skipped ?? {})
        .filter((object) => object.routing && object.repairable)
        .map((object) => object.slug),
    ].filter((name) => name !== slug && slugKind(name) === kind).length;
    if (!before && held >= LIMITS[kind])
      throw new RoutingError(
        "limit",
        `${slug}: the agent already has ${LIMITS[kind]} of these; remove one first`,
      );
  }
  const { [slug]: _, ...routing } = record.routing ?? {};
  const { [slug]: __, ...skipped } = record.skipped ?? {};
  return {
    record: {
      ...record,
      routing:
        next === null
          ? routing
          : {
              ...routing,
              [slug]: {
                slug,
                value: next,
                head: before?.head ?? "",
                signer: before?.signer ?? "",
                modifiedAt: now,
              },
            },
      skipped,
    },
    write: { changed: true, before, head: undefined },
  };
}

/** The most text one diagnostic holds. */
export const DIAGNOSTIC_BYTES = 8_192;

export type Diagnostic = Readonly<{
  outcome: "drop" | "handled";
  /** The route's key: `mention`, or the watch or timer's `watch/<id>`. */
  route: string;
  /** The target the route or choice took: `turn`, `drop` or `fn:<id>`. */
  option: string;
  /** Written by the runtime, never taken from a function. */
  reason: string;
  /** The wake's event id, when it has one. */
  event?: string;
  /** A link to it, when the runtime knows its channel. */
  link?: string;
}>;

/** The kind:9 message that reports `diagnostic` in diagnostics channel
 * `channel` (NIP-AP "Diagnostics channel"): names and ids, never the wake's
 * content. */
export function diagnosticTemplate(channel: string, diagnostic: Diagnostic) {
  const { outcome, route, option, reason, event, link } = diagnostic ?? {};
  if (outcome !== "drop" && outcome !== "handled")
    throw new Error("A diagnostic's outcome is drop or handled");
  if (!/^(mention|watch\/[!-~]{1,64})$/.test(route ?? ""))
    throw new Error("A diagnostic's route is mention or watch/<id>");
  if (!/^(turn|drop|fn:[A-Za-z0-9._-]{1,64})$/.test(option ?? ""))
    throw new Error("A diagnostic's option is turn, drop or fn:<id>");
  if (!label(reason) || !reason)
    throw new Error("A diagnostic needs a reason label");
  if (event !== undefined && !/^[0-9a-f]{64}$/.test(event))
    throw new Error("A diagnostic's event is an event id");
  if (link !== undefined) {
    if (!label(link, 1_024)) throw new Error("A diagnostic's link is a URL");
    try {
      new URL(link);
    } catch {
      throw new Error("A diagnostic's link is a URL");
    }
  }
  return {
    kind: 9,
    content: `${outcome} ${route} → ${option}: ${reason}`,
    tags: [
      ["h", channel],
      ["outcome", outcome],
      ["route", route],
      ["option", option],
      ["reason", reason],
      ...(event ? [["event", event]] : []),
      ...(link ? [["link", link]] : []),
    ],
  };
}
