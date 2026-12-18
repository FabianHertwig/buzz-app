// Pure NIP-SL (Send Later) wire contract: NIP-11 descriptor parsing,
// plaintext kind:30360 instruction validation, and inner kind:9 verification.
// Safe for both browser/client modules and the Node browser-host broker.
import { eventDto, type RelayEvent } from "./events.ts";

export const SCHEDULE_KIND = 30360;
export const SCHEDULE_STATUS_KIND = 30361;
export const SCHEDULED_SEND_EXTENSION = "nip-sl";
export const SCHEDULE_ALT = "Scheduled message";
/** Largest complete signed kind:30360 event: relay default 512 KiB frame minus
 * the `["EVENT",…]` wrapper. Mirrors `CANVAS_MAX_EVENT_BYTES`. */
export const SCHEDULE_MAX_EVENT_BYTES = 512 * 1024 - 16;
/** Clock skew allowed for `not_before` on a send now (NIP-SL check 9). */
export const SCHEDULE_PAST_TOLERANCE_SECS = 60;
/** Hard ceiling on broker-admitted NIP-SL query `limit` (clamped by relay `max_limit`). */
export const SCHEDULE_MAX_QUERY_LIMIT = 2000;
/** Longest `release_window` a client honours. NIP-SL caps it at the relay's
 * `created_at` tolerance; a larger value is a broken descriptor. */
export const SCHEDULE_MAX_RELEASE_WINDOW_SECS = 86_400;
/** Largest complete-read response either host accepts. */
export const SCHEDULE_QUERY_MAX_BYTES = 16 * 1024 * 1024;
/** A complete read returns up to `2 * max_pending` instructions in one
 * response. Each takes its escaped content (at most twice its bytes) and this
 * much for its other fields, so larger content than the share is refused. */
const SCHEDULE_EVENT_OVERHEAD_BYTES = 1024;

export type ScheduledSendLimits = Readonly<{
  /** New sends and replacements are accepted; when false only cancels and reads are. */
  accepting: boolean;
  /** How far ahead a message may be scheduled, in seconds. */
  maxAhead: number;
  /** Maximum pending sends (and retained ended instructions) per author per community. */
  maxPending: number;
  /** How late after `not_before` the relay may still release a message, in seconds. */
  window: number;
  /** How long the instruction of a failed or missed send stays readable, in seconds. */
  textRetention: number;
  /** How long a status stays readable, in seconds. */
  statusRetention: number;
  /** Maximum UTF-8 byte length of instruction `content`. */
  maxContentLen: number;
  /** The relay's NIP-11 `max_limit`: one request returns every instruction. */
  maxLimit: number;
  /** The relay's NIP-11 `self` pubkey (64 lowercase hex) that signs kind:30361 statuses. */
  relaySelf: string;
}>;

const utf8 = new TextEncoder();
export const utf8Bytes = (value: string) => utf8.encode(value).length;

const HEX_64 = /^[0-9a-f]{64}$/;
const HEX_32 = /^[0-9a-f]{32}$/;
const DECIMAL = /^(0|[1-9][0-9]*)$/;
const SIGNED_EVENT_KEYS = [
  "id",
  "pubkey",
  "created_at",
  "kind",
  "tags",
  "content",
  "sig",
] as const;

export const isHex64 = (value: unknown): value is string =>
  typeof value === "string" && HEX_64.test(value);

export const isScheduleId = (value: unknown): value is string =>
  typeof value === "string" && HEX_32.test(value);

export const positive = (value: unknown): number | undefined =>
  Number.isSafeInteger(value) && (value as number) > 0
    ? (value as number)
    : undefined;

export const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** NIP-ER decimal grammar: ASCII digits only, no leading zero, safe integer. */
export function parseDecimal(raw: string | undefined): number | undefined {
  if (!raw || !DECIMAL.test(raw)) return undefined;
  const value = Number(raw);
  return value <= Number.MAX_SAFE_INTEGER ? value : undefined;
}

function buildScheduledSendLimits(raw: {
  accepting: unknown;
  relaySelf: unknown;
  maxAhead: unknown;
  maxPending: unknown;
  window: unknown;
  textRetention: unknown;
  statusRetention: unknown;
  maxContentLen: unknown;
  maxLimit: unknown;
}): ScheduledSendLimits | undefined {
  if (typeof raw.accepting !== "boolean" || !isHex64(raw.relaySelf))
    return undefined;
  const maxAhead = positive(raw.maxAhead);
  const maxPending = positive(raw.maxPending);
  const window = positive(raw.window);
  const textRetention = positive(raw.textRetention);
  const statusRetention = positive(raw.statusRetention);
  const maxContentLen = positive(raw.maxContentLen);
  const maxLimit = positive(raw.maxLimit);
  if (
    !maxAhead ||
    !maxPending ||
    !window ||
    window <= SCHEDULE_PAST_TOLERANCE_SECS ||
    window > SCHEDULE_MAX_RELEASE_WINDOW_SECS ||
    !textRetention ||
    !statusRetention ||
    statusRetention <= textRetention ||
    !maxContentLen ||
    !maxLimit ||
    maxLimit < 2 * maxPending
  )
    return undefined;
  const readShare = Math.floor(
    (SCHEDULE_QUERY_MAX_BYTES / (2 * maxPending) -
      SCHEDULE_EVENT_OVERHEAD_BYTES) /
      2,
  );
  if (readShare < 1) return undefined;
  return Object.freeze({
    accepting: raw.accepting,
    maxAhead,
    maxPending,
    window,
    textRetention,
    statusRetention,
    maxContentLen: Math.min(maxContentLen, readShare),
    maxLimit,
    relaySelf: raw.relaySelf,
  });
}

/** Offered only where NIP-11 advertises `"nip-sl"`, a valid `self`
 * pubkey, and a complete v1 `send_later` descriptor with `max_limit >= 2 * max_pending`.
 * Missing or mistyped members mean no support (NIP-SL §Support). */
export function scheduledSendLimits(
  info: Record<string, unknown>,
): ScheduledSendLimits | undefined {
  if (
    !Array.isArray(info.supported_extensions) ||
    !info.supported_extensions.includes(SCHEDULED_SEND_EXTENSION)
  )
    return undefined;
  const descriptor = record(info.send_later);
  const limitation = record(descriptor?.limitation);
  if (
    descriptor?.v !== 1 ||
    !Array.isArray(descriptor.kinds) ||
    !descriptor.kinds.includes(9) ||
    !limitation
  )
    return undefined;
  // A complete read is one unpaged request, so the relay must return every
  // pending and every kept ended instruction at once.
  return buildScheduledSendLimits({
    accepting: descriptor.accepting,
    relaySelf: info.self,
    maxAhead: limitation.max_not_before_delta,
    maxPending: limitation.max_pending,
    window: limitation.release_window,
    textRetention: limitation.text_retention,
    statusRetention: limitation.status_retention,
    maxContentLen: limitation.max_content_len,
    maxLimit: record(info.limitation)?.max_limit,
  });
}

/** Validate a serialized `ScheduledSendLimits` transferred across the broker boundary. */
export function parseScheduledSendLimits(
  value: unknown,
): ScheduledSendLimits | undefined {
  const item = record(value);
  if (!item) return undefined;
  return buildScheduledSendLimits({
    accepting: item.accepting,
    relaySelf: item.relaySelf,
    maxAhead: item.maxAhead,
    maxPending: item.maxPending,
    window: item.window,
    textRetention: item.textRetention,
    statusRetention: item.statusRetention,
    maxContentLen: item.maxContentLen,
    maxLimit: item.maxLimit,
  });
}

/** Exact 7-member canonical representation of a signed event for NIP-SL `content`. */
export function canonicalSignedMessage(message: RelayEvent) {
  return {
    id: message.id,
    pubkey: message.pubkey,
    created_at: message.created_at,
    kind: message.kind,
    tags: message.tags,
    content: message.content,
    sig: message.sig,
  };
}

export type ParsedInstructionTags = Readonly<{
  d: string;
  generation: number;
  notBefore?: number;
}>;

/** Parse NIP-SL `kind:30360` tags: exactly one `d`, one `generation`, at most
 * one `alt`, and one `not_before` iff active. No other tags or extra values. */
export function parseInstructionTags(
  tags: unknown,
): ParsedInstructionTags | undefined {
  if (!Array.isArray(tags)) return undefined;
  const seen = new Map<string, string>();
  for (const tag of tags) {
    if (
      !Array.isArray(tag) ||
      tag.length !== 2 ||
      typeof tag[0] !== "string" ||
      typeof tag[1] !== "string"
    )
      return undefined;
    const [name, value] = tag;
    if (
      name !== "d" &&
      name !== "generation" &&
      name !== "not_before" &&
      name !== "alt"
    )
      return undefined;
    if (seen.has(name)) return undefined;
    seen.set(name, value);
  }
  const d = seen.get("d");
  if (!isScheduleId(d)) return undefined;
  const generation = parseDecimal(seen.get("generation"));
  if (!generation || generation < 1) return undefined;
  const rawNotBefore = seen.get("not_before");
  if (rawNotBefore === undefined) return { d, generation };
  const notBefore = parseDecimal(rawNotBefore);
  if (notBefore === undefined) return undefined;
  return { d, generation, notBefore };
}

/** Parse and verify the plaintext JSON signed `kind:9` message carried by an
 * active `kind:30360` instruction (NIP-SL §Instruction). */
export function parseInnerScheduledMessage(
  content: string,
  expectedAuthor: string,
  expectedNotBefore: number,
): RelayEvent | undefined {
  if (!content) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return undefined;
  }
  const object = record(parsed);
  if (!object) return undefined;
  const keys = Object.keys(object);
  if (
    keys.length !== SIGNED_EVENT_KEYS.length ||
    !SIGNED_EVENT_KEYS.every((key) => Object.hasOwn(object, key))
  )
    return undefined;
  let message: RelayEvent;
  try {
    message = eventDto(object);
  } catch {
    return undefined;
  }
  if (
    message.pubkey !== expectedAuthor ||
    message.kind !== 9 ||
    message.created_at !== expectedNotBefore
  )
    return undefined;
  const channels = message.tags.filter((tag) => tag[0] === "h");
  if (
    channels.length !== 1 ||
    typeof channels[0]?.[1] !== "string" ||
    channels[0][1].length === 0
  )
    return undefined;
  return message;
}

export type OpenedInstruction = Readonly<{
  d: string;
  generation: number;
  sendAt?: number;
  message?: RelayEvent;
}>;

/** Open and validate a verified `kind:30360` instruction event for `viewer`. */
export function openScheduledInstruction(
  event: RelayEvent,
  viewer: string,
): OpenedInstruction | undefined {
  if (event.kind !== SCHEDULE_KIND || event.pubkey !== viewer) return undefined;
  const parsed = parseInstructionTags(event.tags);
  if (!parsed) return undefined;
  if (parsed.notBefore === undefined) {
    return event.content === ""
      ? { d: parsed.d, generation: parsed.generation }
      : undefined;
  }
  const message = parseInnerScheduledMessage(
    event.content,
    viewer,
    parsed.notBefore,
  );
  if (!message) return undefined;
  return {
    d: parsed.d,
    generation: parsed.generation,
    sendAt: parsed.notBefore,
    message,
  };
}

/** Host-boundary validator for signing or publishing a `kind:30360` template/event. */
export function validScheduleInstructionTemplate(
  event: unknown,
  viewer: string,
  limits: Pick<ScheduledSendLimits, "accepting" | "maxAhead" | "maxContentLen">,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  const item = record(event);
  if (
    !item ||
    item.kind !== SCHEDULE_KIND ||
    typeof item.content !== "string" ||
    !Number.isSafeInteger(item.created_at)
  )
    return false;
  const createdAt = item.created_at as number;
  if (
    createdAt < nowSeconds - SCHEDULE_PAST_TOLERANCE_SECS ||
    createdAt > nowSeconds + 3600
  )
    return false;
  const parsed = parseInstructionTags(item.tags);
  if (!parsed) return false;
  if (parsed.notBefore === undefined) return item.content === "";
  if (!limits.accepting) return false;
  if (
    parsed.notBefore < nowSeconds - SCHEDULE_PAST_TOLERANCE_SECS ||
    parsed.notBefore > nowSeconds + limits.maxAhead
  )
    return false;
  if (
    !item.content ||
    utf8Bytes(item.content) > limits.maxContentLen ||
    utf8Bytes(JSON.stringify(item)) > SCHEDULE_MAX_EVENT_BYTES
  )
    return false;
  return !!parseInnerScheduledMessage(item.content, viewer, parsed.notBefore);
}

const INSTRUCTION_QUERY_KEYS = new Set([
  "kinds",
  "authors",
  "limit",
  "consistency",
  "#d",
]);
const STATUS_QUERY_KEYS = new Set([
  "kinds",
  "#p",
  "limit",
  "consistency",
  "#d",
]);

/** True when any filter in a query mentions `kind:30360` or `kind:30361`,
 * regardless of `limit`, so broker query guardrails and response byte caps
 * apply uniformly across all scheduled-send reads. */
export function mentionsScheduledSendKind(filters: unknown): boolean {
  const mentions = (raw: unknown): boolean => {
    const filter = record(raw);
    return (
      (Array.isArray(filter?.kinds) &&
        filter.kinds.some(
          (kind) => kind === SCHEDULE_KIND || kind === SCHEDULE_STATUS_KIND,
        )) ||
      // A wrapped query, such as an artifact summary, counts too.
      (filter?.query !== undefined && mentions(filter.query))
    );
  };
  return Array.isArray(filters) && filters.some(mentions);
}

/** Broker query guardrail for NIP-SL reads, mirroring `isReadSnapshotFilter`:
 * requires a valid relay descriptor, binds the principal to `viewer`,
 * allowlists filter keys, validates `#d`, and caps `limit` at `min(maxLimit, 2000)`. */
export function isScheduledSendQuery(
  filters: unknown,
  viewer: string,
  limits: Pick<ScheduledSendLimits, "maxLimit"> | undefined,
): boolean {
  if (!limits || !isHex64(viewer)) return false;
  if (!Array.isArray(filters) || filters.length < 1 || filters.length > 2)
    return false;
  const maxLimit = Math.min(limits.maxLimit, SCHEDULE_MAX_QUERY_LIMIT);
  const statusPrefix = `${viewer}:`;
  return filters.every((raw) => {
    const filter = record(raw);
    if (
      !filter ||
      !Array.isArray(filter.kinds) ||
      filter.kinds.length !== 1 ||
      !Number.isInteger(filter.limit) ||
      (filter.limit as number) < 1 ||
      (filter.limit as number) > maxLimit
    )
      return false;
    if (filter.consistency !== undefined && filter.consistency !== "strong")
      return false;
    const kind = filter.kinds[0];
    if (kind === SCHEDULE_KIND) {
      if (
        !Array.isArray(filter.authors) ||
        filter.authors.length !== 1 ||
        filter.authors[0] !== viewer ||
        !Object.keys(filter).every((key) => INSTRUCTION_QUERY_KEYS.has(key))
      )
        return false;
      if (filter["#d"] !== undefined) {
        if (
          !Array.isArray(filter["#d"]) ||
          filter["#d"].length < 1 ||
          filter["#d"].length > maxLimit ||
          !filter["#d"].every(isScheduleId)
        )
          return false;
      }
      return true;
    }
    if (kind === SCHEDULE_STATUS_KIND) {
      if (
        !Array.isArray(filter["#p"]) ||
        filter["#p"].length !== 1 ||
        filter["#p"][0] !== viewer ||
        !Object.keys(filter).every((key) => STATUS_QUERY_KEYS.has(key))
      )
        return false;
      if (filter["#d"] !== undefined) {
        if (
          !Array.isArray(filter["#d"]) ||
          filter["#d"].length < 1 ||
          filter["#d"].length > maxLimit ||
          !filter["#d"].every(
            (d) =>
              typeof d === "string" &&
              d.startsWith(statusPrefix) &&
              isScheduleId(d.slice(statusPrefix.length)),
          )
        )
          return false;
      }
      return true;
    }
    return false;
  });
}
