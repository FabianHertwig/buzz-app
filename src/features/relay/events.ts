import {
  getEventHash,
  verifyEvent,
  verifiedSymbol,
  type Event,
  type VerifiedEvent,
} from "nostr-tools";
import { ByteLru } from "./budget.ts";
/** A relay event whose signature has been verified at the transport boundary. */
export type RelayEvent = VerifiedEvent;
/** Event payload shared by locally authored intent and verified relay records.
 * Only RelayEvent carries signature verification; local intent never establishes relay authority. */
export type EventData = Readonly<
  Pick<RelayEvent, "id" | "pubkey" | "created_at" | "kind" | "content" | "tags">
>;
export type ReadFilter = Readonly<{
  kinds?: readonly number[];
  ids?: readonly string[];
  /** NIP-01 single-letter tag filters, including references (#e/#a) and topics (#t). */
  [tag: `#${string}`]: readonly string[] | undefined;
  limit: number;
  authors?: readonly string[];
  /** Read from the writer when resolving uncertain publication or admission. */
  consistency?: "strong";
  /** NIP-AR artifact reads: current heads only, or a `d`'s revision history. */
  artifact?: "current" | "history";
  /** NIP-AR artifact page offset (≤ 10,000). */
  offset?: number;
  until?: number;
  since?: number;
  "#h"?: readonly string[];
  "#d"?: readonly string[];
  "#p"?: readonly string[];
  /** Buzz relay extensions for channel history windows. */
  top_level?: boolean;
  include_aux?: boolean;
  include_summaries?: boolean;
  before_id?: string;
  /** HTTP bridge finite search, home-feed, and thread traversal extensions. */
  search?: string;
  search_mode?: "prefix" | "fulltext";
  /** Only for relays advertising `buzz-search-sort`. */
  search_sort?: "newest";
  /** Only for relays advertising `buzz-search-from`, alongside non-empty `search`. */
  search_from?: "people" | "agents";
  page?: number;
  feed_types?: readonly string[];
  thread_window?: boolean;
  depth_limit?: number;
}>;
// Identity-only evidence for immutable records owned by this admission boundary.
// Neither a caller-provided nostr-tools symbol nor a copied record is proof.
const admitted = new WeakSet<object>();
export function hasEventProof(event: EventData): boolean {
  return admitted.has(event);
}

export function eventDto(value: unknown): RelayEvent {
  const owned = wireEvent(value);
  if (!verifyEvent(owned)) throw invalidEvent();
  return admit(owned);
}

/** A whole query response; one bad event rejects it, as relay reads do. */
export function eventsDto(value: unknown): RelayEvent[] {
  if (!Array.isArray(value))
    throw new Error("Relay response is not an event array");
  return value.map(eventDto);
}

/** Checks that each `sig` is a BIP-340 signature over `id` by `pubkey`; one result per claim. */
export type SignatureVerifier = (
  claims: readonly Readonly<Pick<Event, "id" | "pubkey" | "sig">>[],
  signal?: AbortSignal,
) => Promise<readonly boolean[]>;

/** Checks both NIP-01 SHA-256 `id` derivation and BIP-340 signature off the main thread. */
export type FullEventVerifier = (
  events: readonly Readonly<Event>[],
  signal?: AbortSignal,
) => Promise<readonly boolean[]>;

export const SIGNATURE_CHECK_TIMEOUT_MS = 15_000;

/** One owner's bounded proof memo (an HTTP connection, or a live subscription
 * across its reconnects), not an event/result cache. Only a matching content
 * hash AND exact signature can reuse a successful verification. Retains no
 * payload, authorization, freshness or caller-supplied proof symbols.
 * `prepare` does the synchronous wire checks (plus local SHA-256 when no full
 * native event verifier is supplied) and `settle` sends the memo misses to the
 * host verifier in one call. */
export function createEventVerifier(
  signatures: SignatureVerifier,
  entries = 8192,
  verifyEvents?: FullEventVerifier,
): EventVerifier {
  // Idle sessions periodically re-read the same events. An LRU smaller than that
  // working set misses on every in-order re-read, so keep it well above it.
  const proofs = new ByteLru<string>(entries, entries * 192);
  const proven = (event: Event) => proofs.get(event.id) === event.sig;
  const remember = (event: Event) => {
    // A resume never replays an ephemeral event, so its proof would rarely hit.
    if (event.kind < 20000 || event.kind >= 30000)
      proofs.set(event.id, event.sig, 192); // fixed ASCII id (64) + signature (128)
  };
  const offloadsHash = verifyEvents !== undefined;
  const prepare = (value: unknown): PreparedEvent => {
    const event = wireEvent(value);
    if (!offloadsHash && getEventHash(event) !== event.id) throw invalidEvent();
    return event as PreparedEvent;
  };
  const settle = async (
    events: readonly PreparedEvent[],
    signal?: AbortSignal,
  ): Promise<(RelayEvent | undefined)[]> => {
    signal?.throwIfAborted();
    const pending: PreparedEvent[] = [];
    const invalidHits = new Set<PreparedEvent>();
    for (const event of events) {
      if (proven(event)) {
        if (offloadsHash && getEventHash(event) !== event.id)
          invalidHits.add(event);
      } else {
        pending.push(event);
      }
    }
    const rejected = new Set<PreparedEvent>();
    if (pending.length) {
      if (verifyEvents) {
        const offloadable: PreparedEvent[] = [];
        const fallbackSigned: PreparedEvent[] = [];
        for (const event of pending) {
          if (hasWellFormedStrings(event) && fitsOffloadBudget(event)) {
            offloadable.push(event);
          } else if (getEventHash(event) === event.id) {
            fallbackSigned.push(event);
          } else {
            rejected.add(event);
          }
        }
        if (offloadable.length) {
          const valid = await verifyEvents(offloadable, signal);
          signal?.throwIfAborted();
          if (valid.length !== offloadable.length) throw invalidEvent();
          for (let index = 0; index < offloadable.length; index++) {
            const event = offloadable[index];
            if (event && valid[index] !== true) rejected.add(event);
          }
        }
        if (fallbackSigned.length) {
          const valid = await signatures(
            fallbackSigned.map(({ id, pubkey, sig }) => ({ id, pubkey, sig })),
            signal,
          );
          signal?.throwIfAborted();
          if (valid.length !== fallbackSigned.length) throw invalidEvent();
          for (let index = 0; index < fallbackSigned.length; index++) {
            const event = fallbackSigned[index];
            if (event && valid[index] !== true) rejected.add(event);
          }
        }
      } else {
        const valid = await signatures(
          pending.map(({ id, pubkey, sig }) => ({ id, pubkey, sig })),
          signal,
        );
        signal?.throwIfAborted();
        if (valid.length !== pending.length) throw invalidEvent();
        for (let index = 0; index < pending.length; index++) {
          const event = pending[index];
          if (event && valid[index] !== true) rejected.add(event);
        }
      }
    }
    return events.map((event) => {
      if (rejected.has(event) || invalidHits.has(event)) return undefined;
      remember(event);
      event[verifiedSymbol] = true;
      return admit(event as VerifiedEvent);
    });
  };
  const admitVerified = (events: readonly PreparedEvent[]): RelayEvent[] =>
    events.map((event) => {
      if (offloadsHash && getEventHash(event) !== event.id)
        throw invalidEvent();
      event[verifiedSymbol] = true;
      return admit(event as VerifiedEvent);
    });
  return { offloadsHash, prepare, settle, admitVerified };
}

declare const prepared: unique symbol;
/** A well-formed wire copy whose id matches its hash (or is deferred to native
 * full-event verification); its signature is unchecked. Only `EventVerifier.prepare` produces one. */
export type PreparedEvent = Event & { readonly [prepared]: true };

export type EventVerifier = Readonly<{
  readonly offloadsHash: boolean;
  prepare(value: unknown): PreparedEvent;
  /** One result per input; invalid signatures have no proof. Host failures reject. */
  settle(
    events: readonly PreparedEvent[],
    signal?: AbortSignal,
  ): Promise<(RelayEvent | undefined)[]>;
  /** Admits events whose BIP-340 signature was already checked by the same-origin
   * local host after verifying wire shape and NIP-01 SHA-256 ID locally. */
  admitVerified(events: readonly PreparedEvent[]): RelayEvent[];
}>;

const invalidEvent = () =>
  new Error("Relay supplied a malformed or invalidly signed event");

const MAX_OFFLOAD_EVENT_BYTES = 2 * 1024 * 1024;
const utf8Encoder = new TextEncoder();

function fitsOffloadBudget(event: Event): boolean {
  let maxBytes =
    event.id.length +
    event.pubkey.length +
    event.sig.length +
    event.content.length * 3;
  for (const tag of event.tags) {
    for (const item of tag) maxBytes += item.length * 3;
  }
  if (maxBytes <= MAX_OFFLOAD_EVENT_BYTES) return true;
  let exact =
    event.id.length +
    event.pubkey.length +
    event.sig.length +
    utf8Encoder.encode(event.content).byteLength;
  for (const tag of event.tags) {
    for (const item of tag) exact += utf8Encoder.encode(item).byteLength;
    if (exact > MAX_OFFLOAD_EVENT_BYTES) return false;
  }
  return exact <= MAX_OFFLOAD_EVENT_BYTES;
}

function isWellFormedString(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdfff) {
      if (code > 0xdbff || i + 1 >= value.length) return false;
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return false;
      i++;
    }
  }
  return true;
}

function hasWellFormedStrings(event: Event): boolean {
  if (!isWellFormedString(event.content)) return false;
  for (const tag of event.tags) {
    for (const item of tag) {
      if (!isWellFormedString(item)) return false;
    }
  }
  return true;
}

/** The wire fields of a well-formed event, copied and not yet verified. */
function wireEvent(value: unknown): Event {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw invalidEvent();
  const raw = value as Record<string, unknown>;
  // nostr-tools validates only typeof number here. JSON overflow becomes Infinity
  // and hashes as null; fractions/unsafe integers cannot be protocol timestamps.
  if (
    typeof raw.created_at !== "number" ||
    !Number.isSafeInteger(raw.created_at) ||
    raw.created_at < 0 ||
    typeof raw.kind !== "number" ||
    !Number.isInteger(raw.kind) ||
    raw.kind < 0 ||
    raw.kind > 65535 ||
    typeof raw.id !== "string" ||
    !/^[0-9a-f]{64}$/.test(raw.id) ||
    typeof raw.pubkey !== "string" ||
    !/^[0-9a-f]{64}$/.test(raw.pubkey) ||
    typeof raw.sig !== "string" ||
    !/^[0-9a-f]{128}$/.test(raw.sig) ||
    typeof raw.content !== "string" ||
    !Array.isArray(raw.tags) ||
    raw.tags.some(
      (tag) =>
        !Array.isArray(tag) || tag.some((item) => typeof item !== "string"),
    )
  )
    throw invalidEvent();
  // Copy only wire fields before verification. Never trust a cached verification
  // symbol from a caller-owned object whose signed bytes may have changed.
  return {
    id: raw.id,
    pubkey: raw.pubkey,
    sig: raw.sig,
    created_at: raw.created_at,
    kind: raw.kind,
    content: raw.content,
    tags: raw.tags.map((tag: string[]) => [...tag]),
  };
}

function admit(owned: VerifiedEvent): RelayEvent {
  for (const tag of owned.tags) Object.freeze(tag);
  Object.freeze(owned.tags);
  Object.freeze(owned);
  admitted.add(owned);
  return owned;
}

export const tag = (event: RelayEvent, name: string) =>
  event.tags.find((entry) => entry[0] === name)?.[1];
export const hasTag = (event: RelayEvent, name: string, value: string) =>
  event.tags.some((entry) => entry[0] === name && entry[1] === value);

/** Later created_at wins; ties break on lower id so replay order cannot flip the result. */
export function newer<T extends Pick<EventData, "created_at" | "id">>(
  current: T | undefined,
  candidate: T,
): T {
  return !current ||
    candidate.created_at > current.created_at ||
    (candidate.created_at === current.created_at && candidate.id < current.id)
    ? candidate
    : current;
}
