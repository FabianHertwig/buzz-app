/**
 * The relay's private activity and read-state API, `/buzz/v1` version 2
 * (block/buzz `docs/buzz-v1-activity.md`). Wire shapes and parsing only; the
 * hosts sign and send, and no sync policy lives here.
 */

import { freezeArray } from "../../shared/freeze-array.ts";
import type { FailureReason } from "./http-admission.ts";

/** The only contract this client speaks. Another version shows no relay read
 * state, as the contract asks. */
export const ACTIVITY_API_VERSION = 2;
/** Hosts sign and allow exactly this prefix, so another one fails closed. */
export const ACTIVITY_API_BASE = "/buzz/v1";
export const ACTIVITY_PAGE_LIMIT = 500;
export const ACTIVITY_MAX_INTENTS = 100;
/** The most rows, or removed entries, one relay page carries: a list page
 * asks for at most `ACTIVITY_PAGE_LIMIT` rows, and a `since` read that
 * changed more than this resets instead. */
export const ACTIVITY_PAGE_MAX_CHANGES = 1_000;

/** Host I/O for the API: NIP-98 signing stays with the host. A GET has no
 * body; the query is part of `path`. */
export interface ActivityApiHost {
  request(path: string, body: unknown, signal: AbortSignal): Promise<Response>;
  /** The relay advertised `buzz-v1-carry-state` in NIP-11
   * `supported_extensions`, so protected mute imports can send `carry_state`. */
  readonly carryState?: boolean;
  /** The relay advertised `buzz-v1-follow-sync`: it takes a dated
   * `set_follow` and serves `/me/follows`. */
  readonly followSync?: boolean;
  /** The relay advertised `buzz-v1-read-state-signal`. */
  readonly readStateSignal?: boolean;
}

/** NIP-11 `supported_extensions` entry advertising `/buzz/v1` `carry_state`. */
export const CARRY_STATE_EXTENSION = "buzz-v1-carry-state";
/** The same for a dated `set_follow` and `GET /me/follows`. */
export const FOLLOW_SYNC_EXTENSION = "buzz-v1-follow-sync";
/** NIP-11 `supported_extensions` entry advertising the read-state signal. */
const READ_STATE_SIGNAL_EXTENSION = "buzz-v1-read-state-signal";
/** The ephemeral event that says "read `since` now". */
export const READ_STATE_SIGNAL_KIND = 24260;

/** The message kinds the relay counts as activity (NIP-11 `buzz_v1`
 * `eligible_kinds` at this version). */
export const ACTIVITY_ELIGIBLE_KINDS: readonly number[] = Object.freeze([
  9, 40002, 45001, 45003,
]);

/** NIP-11 `buzz_v1`: present only when the relay mounts the API. */
export function activityApiSupported(info: unknown): boolean {
  if (!info || typeof info !== "object") return false;
  const value = (info as { buzz_v1?: unknown }).buzz_v1;
  if (!value || typeof value !== "object") return false;
  const { version, base_path } = value as Record<string, unknown>;
  return version === ACTIVITY_API_VERSION && base_path === ACTIVITY_API_BASE;
}

function extensionSupported(info: unknown, name: string): boolean {
  if (!info || typeof info !== "object") return false;
  const extensions = (info as { supported_extensions?: unknown })
    .supported_extensions;
  return Array.isArray(extensions) && extensions.includes(name);
}
/** NIP-11 `buzz-v1-carry-state`: present when the relay handles `carry_state`. */
export const carryStateSupported = (info: unknown) =>
  extensionSupported(info, CARRY_STATE_EXTENSION);
/** NIP-11 `buzz-v1-follow-sync`: present when the relay syncs follows. */
export const followSyncSupported = (info: unknown) =>
  extensionSupported(info, FOLLOW_SYNC_EXTENSION);
/** NIP-11 `buzz-v1-read-state-signal`: present when the relay sends it. */
export const readStateSignalSupported = (info: unknown) =>
  extensionSupported(info, READ_STATE_SIGNAL_EXTENSION);

export type ActivityRowKind = "channel" | "dm" | "solo" | "thread";
export type ActivityRow = Readonly<{
  kind: ActivityRowKind;
  id: string;
  channelId: string;
  rootId?: string;
  at: number;
  preview: Readonly<{ id: string; pubkey: string; createdAt: number }> | null;
  unread: boolean;
  muted: boolean;
  /** The message the relay lists the row as marked unread from. */
  unreadFrom?: string | undefined;
  /** The message you last read the row through; absent when the relay does not
   * know it, as after a mark unread moved the position back. */
  readThrough?: string | undefined;
  /** Your read position: the relay arrival time, in whole seconds. */
  readAt?: number | undefined;
  /** The preview, when the relay lists the row as read past it. Kept by id: a
   * live message's `at` is this device's time, not comparable to `readAt`. */
  readPreview?: string | undefined;
}>;
/** Unread rows of each kind over the whole list; `mention` stops at 99. */
export type ActivityTotals = Readonly<{
  channel: number;
  dm: number;
  solo: number;
  thread: number;
  mention: number;
}>;
export type ActivityPage = Readonly<{
  rows: readonly ActivityRow[];
  /** Null when the read found no change: keep the totals you have. */
  totals: ActivityTotals | null;
  /** Conversations left, and threads taken off the list. */
  removed: readonly Readonly<{ kind: ActivityRowKind; id: string }>[];
  next: string | null;
  marker: string | null;
  reset: boolean;
  /** Every mention unread now, by id. Null when nothing changed; undefined
   * when the relay sent none this client can read. */
  unreadMentions?: readonly string[] | null | undefined;
}>;

const HEX = /^[0-9a-f]{64}$/;
const CHANNEL = /^[a-zA-Z0-9_-]{1,128}$/;
const CHANNEL_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Whether `id` matches the relay `/buzz/v1` activity channel ID grammar
 * enforced by both the broker and native host. */
export const isValidActivityChannelId = (id: string) => CHANNEL.test(id);
/** Whether `id` is a UUID accepted by the relay's `/buzz/v1` `ReadTarget`. */
export const isActivityChannelUuid = (id: string) => CHANNEL_UUID.test(id);
/** A list cursor and a `since` marker, as the relay sends them. The broker
 * checks the query it signs with these same patterns; native `activity_param`
 * (src-tauri/src/relay.rs) keeps its own copy, which must change with them. */
export const CURSOR = /^[A-Za-z0-9_-]{1,512}$/;
export const MARKER = /^[0-9.]{1,64}$/;
const ROW_KINDS = new Set<string>(["channel", "dm", "solo", "thread"]);
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const whole = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const matches = (value: unknown, pattern: RegExp): value is string =>
  typeof value === "string" && pattern.test(value);
const list = (value: unknown): readonly unknown[] =>
  Array.isArray(value) ? value : [];

type Preview = NonNullable<ActivityRow["preview"]>;
/** A row's preview: null when it has none, undefined when malformed. */
function parsePreview(raw: unknown): Preview | null | undefined {
  if (raw === null) return null;
  if (!record(raw) || !whole(raw.created_at)) return;
  if (!matches(raw.id, HEX) || !matches(raw.pubkey, HEX)) return;
  return Object.freeze({
    id: raw.id,
    pubkey: raw.pubkey,
    createdAt: raw.created_at,
  });
}

type RowIdentity = Pick<ActivityRow, "kind" | "id" | "channelId" | "rootId">;
/** A conversation row is its own channel, so a `channel_id` that names
 * another one fails it, as every other malformed identity does. The relay
 * always sends one (a non-null UUID); a null fails, as it does on a thread
 * row. */
function conversationIdentity(
  kind: Exclude<ActivityRowKind, "thread">,
  id: unknown,
  channelId: unknown,
): RowIdentity | undefined {
  if (channelId !== undefined && channelId !== id) return;
  return matches(id, CHANNEL) ? { kind, id, channelId: id } : undefined;
}

/** A row's kind, id and channel; a thread row also names its root, which
 * must be its own id. Undefined for an unknown kind or a malformed identity. */
function rowIdentity(raw: Record<string, unknown>): RowIdentity | undefined {
  const kind = rowKind(raw.kind);
  const { id, channel_id: channelId } = raw;
  if (!kind) return;
  if (kind !== "thread") return conversationIdentity(kind, id, channelId);
  if (!matches(id, HEX) || raw.root_id !== id) return;
  return matches(channelId, CHANNEL)
    ? { kind, id, channelId, rootId: id }
    : undefined;
}

/** Whether a row that failed to parse was one this client should have read:
 * anything but a record whose `kind` is a string this client doesn't know.
 * Only well-formed rows of unknown kinds are skipped, as `removedEntry` does. */
const readable = (value: unknown) =>
  !record(value) || typeof value.kind !== "string" || !!rowKind(value.kind);
const rowKind = (value: unknown) =>
  typeof value === "string" && ROW_KINDS.has(value)
    ? (value as ActivityRowKind)
    : undefined;

/** Unread and mute; undefined when either is malformed. */
function rowStatus(
  raw: Record<string, unknown>,
): Pick<ActivityRow, "unread" | "muted"> | undefined {
  const state = raw.state === "default" || raw.state === "muted";
  if (typeof raw.unread !== "boolean" || !state) return;
  return { unread: raw.unread, muted: raw.state === "muted" };
}

/** One row, or undefined for a kind this client does not know (the contract
 * says to ignore those) or a malformed row. */
export function parseActivityRow(raw: unknown): ActivityRow | undefined {
  if (!record(raw) || !whole(raw.at)) return;
  const identity = rowIdentity(raw);
  const status = rowStatus(raw);
  const preview = parsePreview(raw.preview);
  if (!identity || !status) return;
  if (preview === undefined) return;
  return Object.freeze({
    ...identity,
    at: raw.at,
    preview,
    ...status,
    ...(matches(raw.unread_from, HEX) ? { unreadFrom: raw.unread_from } : {}),
    ...(record(raw.read_through) && matches(raw.read_through.id, HEX)
      ? { readThrough: raw.read_through.id }
      : {}),
    ...(record(raw.read_through) && Number.isSafeInteger(raw.read_through.at)
      ? { readAt: raw.read_through.at as number }
      : {}),
    ...(preview &&
    record(raw.read_through) &&
    whole(raw.read_through.at) &&
    raw.read_through.at > raw.at
      ? { readPreview: preview.id }
      : {}),
  });
}

/** A row back in its wire shape, so a list kept across restarts is parsed
 * again by `parseActivityPage`, exactly as the relay's own pages are. */
export function activityRowWire(row: ActivityRow) {
  return {
    kind: row.kind,
    id: row.id,
    channel_id: row.channelId,
    ...(row.rootId ? { root_id: row.rootId } : {}),
    at: row.at,
    preview: row.preview && {
      id: row.preview.id,
      pubkey: row.preview.pubkey,
      created_at: row.preview.createdAt,
    },
    unread: row.unread,
    state: row.muted ? "muted" : "default",
    ...(row.unreadFrom ? { unread_from: row.unreadFrom } : {}),
    ...(row.readThrough || row.readAt !== undefined
      ? { read_through: { id: row.readThrough ?? null, at: row.readAt } }
      : {}),
  };
}

const malformed = () => new Error("Relay read state is malformed");

/** Rows of the kinds this client knows. On a list read a malformed one
 * fails the whole read: skipping it while the marker moves on would lose
 * that change. A write's echoed rows are only a hint, so there it is skipped
 * and the write's outcomes still count. */
function parseRows(
  raw: unknown,
  malformedRow: "fail" | "skip",
): readonly ActivityRow[] {
  const rows: ActivityRow[] = [];
  for (const value of list(raw)) {
    const row = parseActivityRow(value);
    if (row) rows.push(row);
    else if (malformedRow === "fail" && readable(value)) throw malformed();
  }
  return freezeArray(rows);
}

/** `reset`: absent or null means false; anything else but a boolean fails
 * the read. */
function flag(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value !== "boolean") throw malformed();
  return value;
}

/** A cursor or marker: null when the relay sends none, an error when the
 * one it sends is unreadable, since null would mean "no more" or "unchanged". */
function token(value: unknown, pattern: RegExp): string | null {
  if (value === null || value === undefined) return null;
  if (!matches(value, pattern)) throw malformed();
  return value;
}

const TOTAL_KINDS = ["channel", "dm", "solo", "thread", "mention"] as const;
/** Null only when the relay sends none (no change); malformed totals fail
 * the read rather than pass as unchanged. */
function parseTotals(raw: unknown): ActivityTotals | null {
  if (raw === null || raw === undefined) return null;
  if (!record(raw)) throw malformed();
  const totals: Record<string, number> = {};
  for (const kind of TOTAL_KINDS) {
    const value = raw[kind];
    if (!whole(value)) throw malformed();
    totals[kind] = value;
  }
  return Object.freeze(totals as ActivityTotals);
}

/** Conversations left and threads dropped. Anything but an array (or none)
 * fails the read, and so does a known kind's malformed id, like a row. */
function parseRemoved(raw: unknown): ActivityPage["removed"] {
  if (raw === undefined || raw === null) return freezeArray([]);
  if (!Array.isArray(raw) || raw.length > ACTIVITY_PAGE_MAX_CHANGES)
    throw malformed();
  return freezeArray(raw.flatMap(removedEntry));
}

/** One removed entry. A well-formed entry of an unknown kind is skipped;
 * anything else malformed fails the read, as a row does. */
function removedEntry(value: unknown): { kind: ActivityRowKind; id: string }[] {
  if (!record(value) || typeof value.kind !== "string") throw malformed();
  const kind = rowKind(value.kind);
  if (!kind) return [];
  const { id } = value;
  if (!matches(id, kind === "thread" ? HEX : CHANNEL)) throw malformed();
  return [{ kind, id }];
}

/** `unread_mentions.ids`. The badge only refines its count with it, so an
 * unreadable one is undefined rather than failing the list. */
function parseUnreadMentions(raw: unknown): ActivityPage["unreadMentions"] {
  if (raw === null) return null;
  const ids = record(raw) ? raw.ids : undefined;
  if (!Array.isArray(ids) || ids.length > ACTIVITY_PAGE_LIMIT) return;
  return ids.every((id) => matches(id, HEX)) ? freezeArray(ids) : undefined;
}

/** A relay page, or a saved list read back as one with `maxRows` its cap. */
export function parseActivityPage(
  raw: unknown,
  maxRows = ACTIVITY_PAGE_MAX_CHANGES,
): ActivityPage {
  if (!record(raw) || !Array.isArray(raw.rows)) throw malformed();
  if (raw.rows.length > maxRows) throw malformed();
  return Object.freeze({
    rows: parseRows(raw.rows, "fail"),
    totals: parseTotals(raw.totals),
    removed: parseRemoved(raw.removed),
    next: token(raw.next, CURSOR),
    marker: token(raw.marker, MARKER),
    reset: flag(raw.reset),
    unreadMentions: parseUnreadMentions(raw.unread_mentions),
  });
}

export type ActivityTarget = Readonly<{ channelId: string; rootId?: string }>;
export type ReadIntent =
  | Readonly<{
      type: "mark_through";
      target: ActivityTarget;
      messageId: string;
    }>
  | Readonly<{ type: "mark_read"; target: ActivityTarget; messageId: string }>
  | Readonly<{
      type: "mark_unread";
      target: ActivityTarget;
      messageId?: string;
    }>
  | Readonly<{ type: "carry_unread"; target: ActivityTarget }>
  | Readonly<{
      type: "carry_state";
      target: ActivityTarget;
      state: "default" | "muted";
    }>
  | Readonly<{
      type: "set_state";
      target: ActivityTarget;
      state: "default" | "muted";
    }>
  | Readonly<{
      type: "set_follow";
      target: ActivityTarget;
      follow: "followed" | "unfollowed";
      /** When the viewer chose it, Unix seconds: an older choice than the
       * relay's changes nothing. */
      at: number;
    }>;

function wireTarget(raw: unknown): ActivityTarget | undefined {
  if (!record(raw) || !matches(raw.channel_id, CHANNEL)) return;
  if (raw.root_id === undefined) return { channelId: raw.channel_id };
  return matches(raw.root_id, HEX)
    ? { channelId: raw.channel_id, rootId: raw.root_id }
    : undefined;
}

type WireIntent = Readonly<{
  messageId: unknown;
  state: unknown;
  follow: unknown;
  at: unknown;
  target: ActivityTarget;
}>;
const messageId = (value: unknown) => matches(value, HEX);
const absent = (value: unknown) => value === undefined;
const muteState = (intent: WireIntent) =>
  absent(intent.messageId) &&
  (intent.state === "default" || intent.state === "muted");
/** Each intent type's fields beyond the target: a message id it needs, may
 * carry or must not carry, a state only `carry_state` and `set_state` have,
 * and a thread's dated follow only `set_follow` has. */
const INTENT_SHAPES: Readonly<
  Record<ReadIntent["type"], (intent: WireIntent) => boolean>
> = {
  mark_through: (intent) => messageId(intent.messageId) && absent(intent.state),
  mark_read: (intent) => messageId(intent.messageId) && absent(intent.state),
  mark_unread: (intent) =>
    (absent(intent.messageId) || messageId(intent.messageId)) &&
    absent(intent.state),
  carry_unread: (intent) => absent(intent.messageId) && absent(intent.state),
  carry_state: muteState,
  set_state: muteState,
  set_follow: (intent) =>
    absent(intent.messageId) &&
    absent(intent.state) &&
    intent.target.rootId !== undefined &&
    (intent.follow === "followed" || intent.follow === "unfollowed") &&
    whole(intent.at) &&
    intent.at < MAX_AT,
};

/** One wire intent back as a typed one, or undefined when it is not exactly
 * a version 2 shape. Hosts sign only what this accepts. */
export function parseIntentWire(raw: unknown): ReadIntent | undefined {
  if (!record(raw) || typeof raw.type !== "string") return;
  if (!Object.hasOwn(INTENT_SHAPES, raw.type)) return;
  const type = raw.type as ReadIntent["type"];
  const target = wireTarget(raw.target);
  if (!target) return;
  const { message_id, state, follow, at } = raw;
  if (
    !INTENT_SHAPES[type]({ messageId: message_id, state, follow, at, target })
  )
    return;
  return Object.freeze({
    type,
    target,
    ...(absent(raw.message_id) ? {} : { messageId: raw.message_id }),
    ...(absent(raw.state) ? {} : { state: raw.state }),
    ...(type === "set_follow" ? { follow, at } : {}),
  }) as ReadIntent;
}

/** The `POST /me/read-state` body both hosts sign: 1 to 100 intents, each
 * exactly a contract shape, rebuilt from the typed intents so it carries no
 * extra field. Undefined for anything else. */
export function intentBody(raw: unknown) {
  const intents = record(raw) ? raw.intents : undefined;
  if (!Array.isArray(intents)) return;
  if (intents.length < 1 || intents.length > ACTIVITY_MAX_INTENTS) return;
  const typed = intents.map(parseIntentWire);
  if (typed.some(absent)) return;
  return { intents: (typed as ReadIntent[]).map(intentWire) };
}

export type IntentOutcome = "applied" | "blocked" | "invalid" | "unknown";

export function intentWire(intent: ReadIntent) {
  const target = {
    channel_id: intent.target.channelId,
    ...(intent.target.rootId ? { root_id: intent.target.rootId } : {}),
  };
  return {
    type: intent.type,
    target,
    ...("messageId" in intent && intent.messageId
      ? { message_id: intent.messageId }
      : {}),
    ...("state" in intent ? { state: intent.state } : {}),
    ...(intent.type === "set_follow"
      ? { follow: intent.follow, at: intent.at }
      : {}),
  };
}

/** One thread the viewer followed, unfollowed or reset (`auto`), and when. */
export type RelayFollow = Readonly<{
  channelId: string;
  rootId: string;
  follow: "followed" | "unfollowed" | "auto";
  at: number;
}>;
export type FollowPage = Readonly<{
  follows: readonly RelayFollow[];
  /** Where the next read continues: the next page, or later changes. */
  next: number;
  more: boolean;
  /** The relay never reached the position asked for: read from the start. */
  reset: boolean;
}>;
const MAX_AT = 0xffffffff;
const FOLLOWS = new Set<unknown>(["followed", "unfollowed", "auto"]);
function parseFollow(raw: unknown): RelayFollow | undefined {
  if (!record(raw) || !matches(raw.channel_id, CHANNEL)) return;
  if (!matches(raw.root_id, HEX) || !whole(raw.at)) return;
  if (!FOLLOWS.has(raw.follow)) return;
  return Object.freeze({
    channelId: raw.channel_id,
    rootId: raw.root_id,
    follow: raw.follow as RelayFollow["follow"],
    at: raw.at,
  });
}

/** One `GET /me/follows` page. A malformed follow fails it, since `next`
 * would move past that change. */
export function parseFollowPage(raw: unknown): FollowPage {
  if (!record(raw) || !Array.isArray(raw.follows) || !whole(raw.next))
    throw malformed();
  if (raw.follows.length > ACTIVITY_PAGE_LIMIT) throw malformed();
  const follows = raw.follows.map((value) => {
    const follow = parseFollow(value);
    if (!follow) throw malformed();
    return follow;
  });
  return Object.freeze({
    follows: freezeArray(follows),
    next: raw.next,
    more: flag(raw.more),
    reset: flag(raw.reset),
  });
}

export const followsQuery = (after: number) =>
  `/me/follows?after=${after}&limit=${ACTIVITY_PAGE_LIMIT}`;

export type IntentResponse = Readonly<{
  outcomes: readonly IntentOutcome[];
  rows: readonly ActivityRow[];
  /** What each thread an applied `set_follow` named is now. */
  follows: readonly RelayFollow[];
  /** The `content` of the read-state signal this write sends, if any. */
  signal?: string;
}>;

const SETTLED = new Set<unknown>(["applied", "blocked", "invalid"]);
/** An outcome is a bare status or `{status}`; anything else is unknown. */
function outcomeOf(value: unknown): IntentOutcome {
  const status = record(value) ? value.status : value;
  return SETTLED.has(status) ? (status as IntentOutcome) : "unknown";
}

/** Outcomes in request order; a missing or unknown outcome is `unknown`, which
 * the caller retries with the same operands. */
export function parseIntentResponse(
  raw: unknown,
  count: number,
): IntentResponse {
  const body = record(raw) ? raw : {};
  // More outcomes than intents cannot be matched by position: trust none.
  const listed = list(body.outcomes);
  const values = listed.length > count ? [] : listed;
  return Object.freeze({
    outcomes: Object.freeze(
      Array.from({ length: count }, (_, index) => outcomeOf(values[index])),
    ),
    rows: parseRows(
      list(body.rows).slice(0, ACTIVITY_PAGE_MAX_CHANGES),
      "skip",
    ),
    follows: freezeArray(
      list(body.follows)
        .slice(0, ACTIVITY_MAX_INTENTS)
        .flatMap((value) => parseFollow(value) ?? []),
    ),
    ...(typeof body.signal === "string" ? { signal: body.signal } : {}),
  });
}

/** The relay's `/buzz/v1` error codes (block/buzz `api/buzz_v1/auth.rs`). */
const ERROR_CODES = new Set<unknown>([
  "invalid_request",
  "unauthorized",
  "forbidden",
  "not_found",
  "rate_limited",
  "unavailable",
]);
const REQUEST_ID = /^[0-9A-Za-z-]{1,64}$/;
/** The relay's own denials: its code agrees with the status. */
const DENIALS: Readonly<Record<number, string>> = {
  401: "unauthorized",
  403: "forbidden",
};
/** The relay sends `Retry-After: 60` with every 429; a missing or unreadable
 * one waits the same, and none waits past a day. */
const RATE_LIMIT_SECONDS = 60;
function rateLimitPauseMs(headers: Headers) {
  const value = headers.get("retry-after") ?? "";
  const seconds = /^[0-9]{1,6}$/.test(value)
    ? Number(value)
    : RATE_LIMIT_SECONDS;
  return (Math.min(seconds, 86400) + 1) * 1000;
}

/** Both hosts' reading of a `/buzz/v1` error, `{"error":{"code","request_id"}}`:
 * the bounded code and its request id kept, an `unauthorized` 401 or a
 * `forbidden` 403 the relay's own denial, and a `rate_limited` 429 a pause of
 * the shared API lane, since `/buzz/v1` spends the bridge's shared API rate
 * limit (block/buzz `rate_limit_and_replay`). Any other
 * body, such as an edge proxy's page, keeps the generic reading. */
export function activityFailure(
  body: unknown,
  status: number,
  headers: Headers,
): Exclude<ReturnType<FailureReason>, string | undefined> | undefined {
  const error = record(body) ? body.error : undefined;
  if (!record(error) || !ERROR_CODES.has(error.code)) return;
  const code = error.code as string;
  return {
    error: code,
    code,
    ...(matches(error.request_id, REQUEST_ID)
      ? { requestId: error.request_id }
      : {}),
    ...(DENIALS[status] === code ? { denied: true as const } : {}),
    ...(status === 429 && code === "rate_limited"
      ? { quota: "api" as const, retryAfterMs: rateLimitPauseMs(headers) }
      : {}),
  };
}

/** The query of one list read. */
export function activityQuery(
  read: Readonly<
    | { since: string }
    | { before?: string | undefined; limit?: number | undefined }
  >,
) {
  const query = new URLSearchParams();
  if ("since" in read) query.set("since", read.since);
  else {
    query.set("limit", String(read.limit ?? ACTIVITY_PAGE_LIMIT));
    if (read.before) query.set("before", read.before);
  }
  return `/me/activity?${query.toString()}`;
}
