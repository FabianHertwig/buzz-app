// Agent routing (NIP-AP "Routing"): routes, functions and the routing
// settings are Attention records of their own schema, `agent-routing/v1`,
// read and written with the rest of the attention set. This module holds what
// is theirs: the value checks and limits, which records a reader leaves out
// (a function another member signed, a route its wake can't take, one over a
// group limit), and the classifier hash.
import { canonical } from "./attention-objects";
import type { RelayHead } from "./attention-relay";
import type { SkippedObject } from "./store";

export const ROUTING_SCHEMA = "agent-routing/v1";
/** NIP-AP "Routing limits": a set holds at most these, beside the other
 * Attention records and counting toward the same head limit. */
export const ROUTE_LIMIT = 250;
export const FUNCTION_LIMIT = 64;
export const SETTINGS_SLUG = "routing/settings";
export const DEFAULT_TIMEOUT_SECS = 15;
export const DEFAULT_MIN_CONFIDENCE = 0.8;

const encoder = new TextEncoder();
const bytes = (text: string) => encoder.encode(text).length;

/** A refused routing write. */
export class RoutingError extends Error {
  constructor(
    readonly code: "invalid" | "limit",
    message: string,
  ) {
    super(message);
  }
}

/** A dictionary with no inherited keys, so a function id such as
 * `__proto__` or `constructor` is an ordinary entry. */
const dictionary = <Value>() => Object.create(null) as Record<string, Value>;

export type RouteValue = Readonly<{
  type: "route";
  to?: string;
  choice?: Readonly<{
    instructions: string;
    options: Readonly<Record<string, string>>;
  }>;
  min_confidence?: number;
  migrated?: true;
  classifier_hash?: string;
}>;
export type FunctionValue = Readonly<{
  type: "function";
  language: string;
  tools: readonly string[];
  source: string;
  timeout_secs?: number;
  name?: string;
}>;
export type SettingsValue = Readonly<{
  type: "routing-settings";
  telemetry: boolean;
}>;
export type RoutingValue = RouteValue | FunctionValue | SettingsValue;

/** What a slug names: the group it counts in. */
export type RoutingKind = "route" | "function" | "settings";

const ID = /^[A-Za-z0-9._-]{1,64}$/;
const WATCH_ID = /^[!-~]{1,64}$/;
const TARGET = /^(turn|drop|fn:[A-Za-z0-9._-]{1,64})$/;
/** U+0000-U+001F and U+007F-U+009F. */
const hasControl = (value: string) =>
  [...value].some((char) => {
    const code = char.codePointAt(0) ?? 0;
    return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
  });

/** The group a slug is in, or undefined when it is none of the four. */
export function slugKind(slug: string): RoutingKind | undefined {
  if (slug === SETTINGS_SLUG) return "settings";
  if (slug === "route/mention") return "route";
  if (slug.startsWith("route/watch/"))
    return WATCH_ID.test(slug.slice("route/watch/".length))
      ? "route"
      : undefined;
  if (slug.startsWith("fn/"))
    return ID.test(slug.slice(3)) ? "function" : undefined;
  return undefined;
}

/** Whether `slug` is at a routing prefix, valid or not: a record there is
 * routing's, whatever its schema. */
export const routingSlugged = (slug: string) =>
  /^(route|fn|routing)\//.test(slug);

/** The slug of the route for `key`: `mention`, or a watch or timer's whole
 * slug, `watch/<id>`. */
export const routeSlug = (key: string) => `route/${key}`;
export const functionSlug = (id: string) => `fn/${id}`;

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown, max?: number): value is string =>
  typeof value === "string" &&
  !value.includes("\u0000") &&
  (max === undefined || bytes(value) <= max);
export const label = (value: unknown, max = 256): value is string =>
  text(value, max) && !hasControl(value);
const exactly = (value: Record<string, unknown>, allowed: readonly string[]) =>
  Object.keys(value).find((key) => !allowed.includes(key));

function routeProblem(value: Record<string, unknown>) {
  const unknown = exactly(value, [
    "type",
    "to",
    "choice",
    "min_confidence",
    "migrated",
    "classifier_hash",
  ]);
  if (unknown) return `Unknown field ${unknown}`;
  const { to, choice } = value;
  if ((to === undefined) === (choice === undefined))
    return "A route has exactly one of to and choice";
  if (to !== undefined) {
    if (typeof to !== "string" || !TARGET.test(to))
      return "to is turn, drop or fn:<id>";
    for (const key of ["min_confidence", "migrated", "classifier_hash"])
      if (value[key] !== undefined) return `${key} is valid only with choice`;
    return undefined;
  }
  if (!isObject(choice)) return "choice is an object";
  if (exactly(choice, ["instructions", "options"]))
    return "choice has only instructions and options";
  if (!text(choice.instructions, 8_192))
    return "choice instructions are text of at most 8,192 bytes";
  const options = choice.options;
  if (!isObject(options)) return "choice options is an object";
  const targets = Object.keys(options);
  if (targets.length < 2 || targets.length > 8)
    return "choice has 2 to 8 options";
  for (const target of targets) {
    if (!TARGET.test(target)) return `${target} is not turn, drop or fn:<id>`;
    if (!text(options[target], 2_048))
      return `option ${target} is text of at most 2,048 bytes`;
  }
  const confidence = value.min_confidence;
  if (
    confidence !== undefined &&
    (typeof confidence !== "number" || !(confidence > 0 && confidence <= 1))
  )
    return "min_confidence is above 0 and at most 1";
  if (value.migrated !== undefined && value.migrated !== true)
    return "migrated is true";
  const hash = value.classifier_hash;
  if (
    hash !== undefined &&
    (typeof hash !== "string" || !/^[0-9a-f]{32}$/.test(hash))
  )
    return "classifier_hash is 32 lowercase hex characters";
  return undefined;
}

function functionProblem(value: Record<string, unknown>) {
  const unknown = exactly(value, [
    "type",
    "language",
    "tools",
    "source",
    "timeout_secs",
    "name",
  ]);
  if (unknown) return `Unknown field ${unknown}`;
  if (
    typeof value.language !== "string" ||
    !/^[a-z]{1,16}$/.test(value.language)
  )
    return "language is 1 to 16 lowercase letters";
  const tools = value.tools;
  if (
    !Array.isArray(tools) ||
    tools.length > 64 ||
    !tools.every((tool) => label(tool)) ||
    new Set(tools).size !== tools.length
  )
    return "tools is a list of 0 to 64 unique labels";
  if (!text(value.source, 49_152))
    return "source is text of at most 49,152 bytes";
  const timeout = value.timeout_secs;
  if (
    timeout !== undefined &&
    !(
      typeof timeout === "number" &&
      Number.isInteger(timeout) &&
      timeout >= 1 &&
      timeout <= 20
    )
  )
    return "timeout_secs is an integer from 1 to 20";
  if (value.name !== undefined && !label(value.name)) return "name is a label";
  return undefined;
}

/** Why `value` is not a valid value for `slug`, or undefined. */
export function valueProblem(slug: string, value: unknown) {
  const kind = slugKind(slug);
  if (!kind) return `${slug} is not a routing slug`;
  if (!isObject(value)) return "The value is not a JSON object";
  const type = {
    route: "route",
    function: "function",
    settings: "routing-settings",
  }[kind];
  if (value.type !== type) return `The value's type is ${type}`;
  switch (kind) {
    case "route":
      return routeProblem(value);
    case "function":
      return functionProblem(value);
    case "settings":
      if (exactly(value, ["type", "telemetry"])) return "Unknown field";
      return typeof value.telemetry === "boolean"
        ? undefined
        : "telemetry is true or false";
  }
}

/** One record as read: its value, head and signer. */
export type RoutingEntry<Value extends RoutingValue = RoutingValue> = Readonly<{
  slug: string;
  value: Value;
  /** The head's event id. */
  head: string;
  signer: string;
  modifiedAt: number;
}>;
/** A record a reader leaves out, and why. */
export type SkippedRouting = Readonly<{
  slug: string;
  problem: string;
  head: string;
  modifiedAt: number;
  /** Set when the record is valid and trusted and only a route its wake
   * can't take: its writer can read it, so it can repair or remove it.
   * Absent for any other skipped record (unreadable, foreign-signed, or over
   * a limit), which only the agent owner's removal replaces. */
  entry?: RoutingEntry;
}>;
/** The agent's routing, as one read of its Attention. */
export type RoutingSet = Readonly<{
  channel: string;
  /** By route key: `mention`, or the watch or timer's `watch/<id>`. */
  routes: Readonly<Record<string, RoutingEntry<RouteValue>>>;
  /** By function id. */
  functions: Readonly<Record<string, RoutingEntry<FunctionValue>>>;
  settings?: RoutingEntry<SettingsValue>;
  /** Each record not applied, by slug. */
  skipped: Readonly<Record<string, SkippedRouting>>;
  /** Each routing head the channel holds, valid or not, by slug. */
  heads: Readonly<Record<string, RelayHead>>;
  /** How many heads that is. */
  count: number;
}>;

const LIMITS = {
  route: ROUTE_LIMIT,
  function: FUNCTION_LIMIT,
  settings: 1,
} as const;
export const limitOf = (kind: RoutingKind) => LIMITS[kind];

/** Whether `signer` is the agent or its owner. */
export const signedByTrusted = (
  signer: string,
  trust: Readonly<{ agent: string; owner: string }>,
) => signer === trust.agent || signer === trust.owner;

/** Why a runtime leaves out the record of `slug` that `signer` signed, or
 * undefined. NIP-AP "Routing security": a function is code from the relay, so
 * a runtime runs it only from a revision the agent or its owner signed. Every
 * other record trusts the channel's roster, as attention records do. */
export const signerProblem = (
  slug: string | undefined,
  signer: string,
  trust: Readonly<{ agent: string; owner: string }>,
) =>
  slug?.startsWith("fn/") && !signedByTrusted(signer, trust)
    ? "A function must be signed by the agent or its owner"
    : undefined;

/** The slugs of the agent's timers in its Attention. */
export type WakeTimers = ReadonlySet<string>;

/** Why the route `value` at `slug` does not fit the wake it names, or
 * undefined. A timer brings no event to choose on or to drop (NIP-AP
 * "Routing records"), so a choice or a drop is for a watch. The one rule the
 * reader skips a route by and a writer refuses one by. */
export function wakeProblem(slug: string, value: unknown, timers: WakeTimers) {
  if (!slug.startsWith("route/watch/") || !isObject(value)) return undefined;
  if (!value.choice && value.to !== "drop") return undefined;
  return timers.has(slug.slice("route/".length))
    ? "A timer's route is turn or fn:<id>"
    : undefined;
}

/** The first 16 bytes, as hex, of the SHA-256 of a watch's `classifier`
 * serialized as RFC 8785 canonical JSON (NIP-AP "Classifier migration"). */
export async function classifierHash(classifier: unknown) {
  const hash = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      encoder.encode(JSON.stringify(canonical(classifier))),
    ),
  );
  return [...hash.slice(0, 16)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/** The routing records of one set, settled as "Limits" settles the others:
 * each group applies its first records by slug and skips the rest, and a
 * route its wake can't take is skipped too, but stays its writer's to
 * repair. `skipped` already holds the records that failed their checks. */
export function settleRouting(
  valid: readonly RoutingEntry[],
  timers: WakeTimers,
  skipped: Readonly<Record<string, SkippedObject>>,
) {
  const routing: Record<string, RoutingEntry> = {};
  const settled: Record<string, SkippedObject> = { ...skipped };
  const counts = { route: 0, function: 0, settings: 0 };
  for (const entry of [...valid].sort((a, b) => (a.slug < b.slug ? -1 : 1))) {
    const kind = slugKind(entry.slug) as RoutingKind;
    const problem =
      ++counts[kind] > LIMITS[kind]
        ? `Over the limit of ${LIMITS[kind]} ${kind === "settings" ? "routing settings" : `${kind}s`}`
        : undefined;
    const unfit = problem
      ? undefined
      : wakeProblem(entry.slug, entry.value, timers);
    if (problem ?? unfit)
      settled[entry.slug] = {
        slug: entry.slug,
        value: entry.value,
        modifiedAt: entry.modifiedAt,
        problem: (problem ?? unfit) as string,
        routing: true,
        // Valid and trusted: only its wake doesn't fit.
        ...(unfit && { repairable: true as const }),
      };
    else routing[entry.slug] = entry;
  }
  return { routing, skipped: settled };
}

/** The routing of one agent as its controller reads it, from what its
 * Attention shows: the records that apply, and the skipped ones of routing's
 * schema. `head` gives a record's head id, and `heads` the routing heads. */
export function routingSetOf(input: {
  channel: string;
  routing: Readonly<Record<string, RoutingEntry>>;
  skipped: Readonly<Record<string, SkippedObject>>;
  heads: Readonly<Record<string, RelayHead>>;
}): RoutingSet {
  const routes = dictionary<RoutingEntry<RouteValue>>();
  const functions = dictionary<RoutingEntry<FunctionValue>>();
  let settings: RoutingEntry<SettingsValue> | undefined;
  for (const entry of Object.values(input.routing)) {
    const kind = slugKind(entry.slug);
    if (kind === "route")
      routes[entry.slug.slice("route/".length)] =
        entry as RoutingEntry<RouteValue>;
    else if (kind === "function")
      functions[entry.slug.slice(3)] = entry as RoutingEntry<FunctionValue>;
    else if (kind === "settings")
      settings = entry as RoutingEntry<SettingsValue>;
  }
  const skipped = dictionary<SkippedRouting>();
  for (const row of Object.values(input.skipped)) {
    if (!row.routing) continue;
    skipped[row.slug] = {
      slug: row.slug,
      problem: row.problem,
      head: input.heads[row.slug]?.id ?? "",
      modifiedAt: row.modifiedAt,
      ...(row.repairable && {
        entry: {
          slug: row.slug,
          value: row.value as RoutingValue,
          head: input.heads[row.slug]?.id ?? "",
          signer: "",
          modifiedAt: row.modifiedAt,
        },
      }),
    };
  }
  const heads = dictionary<RelayHead>();
  for (const [slug, head] of Object.entries(input.heads))
    if (slugKind(slug) || input.skipped[slug]?.routing) heads[slug] = head;
  return {
    channel: input.channel,
    routes,
    functions,
    ...(settings && { settings }),
    skipped,
    heads,
    count: Object.keys(heads).length,
  };
}
