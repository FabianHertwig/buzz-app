import { eventDto, type EventData, type RelayEvent } from "./events.ts";
import {
  READ_SNAPSHOT_BYTES,
  READ_SNAPSHOT_EVENTS,
} from "./read-state-host.ts";
import { record } from "./read-state-model.ts";
import { yieldToHost } from "./yield.ts";

function jsonStringBytes(value: string): number {
  let bytes = 2;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x80) {
      if (
        code === 0x22 ||
        code === 0x5c ||
        code === 0x08 ||
        code === 0x0c ||
        code === 0x0a ||
        code === 0x0d ||
        code === 0x09
      ) {
        bytes += 2;
      } else if (code < 0x20) {
        bytes += 6;
      } else {
        bytes += 1;
      }
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 6;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function uintDigits(value: number): number {
  if (value < 10) return 1;
  return Math.floor(Math.log10(value)) + 1;
}

function jsonEventBytes(event: EventData & { sig: string }): number {
  let bytes =
    329 +
    uintDigits(event.created_at) +
    uintDigits(event.kind) +
    jsonStringBytes(event.content);
  for (let i = 0; i < event.tags.length; i++) {
    if (i > 0) bytes += 1;
    bytes += 2;
    const tag = event.tags[i];
    if (!tag) continue;
    for (let j = 0; j < tag.length; j++) {
      if (j > 0) bytes += 1;
      const item = tag[j];
      if (item !== undefined) bytes += jsonStringBytes(item);
    }
  }
  return bytes;
}

export function readSnapshotCommunity(value: unknown): string | undefined {
  if (
    !record(value) ||
    value.version !== 1 ||
    typeof value.community_id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
      value.community_id,
    )
  )
    return;
  return value.community_id;
}
export const readSnapshotFilter = (viewer: string) => [
  { kinds: [30078], authors: [viewer], read_state_snapshot: 1 },
];
export function isReadSnapshotFilter(raw: unknown, viewer: string): boolean {
  if (!Array.isArray(raw) || raw.length !== 1 || !record(raw[0])) return false;
  const filter = raw[0];
  return (
    Object.keys(filter).sort().join(",") ===
      "authors,kinds,read_state_snapshot" &&
    filter.read_state_snapshot === 1 &&
    Array.isArray(filter.kinds) &&
    filter.kinds.length === 1 &&
    filter.kinds[0] === 30078 &&
    Array.isArray(filter.authors) &&
    filter.authors.length === 1 &&
    filter.authors[0] === viewer
  );
}
/** Complete at the writer's cut only; not a CAS revision, message total or live cursor. */
export type VerifySnapshotEvents = (
  events: readonly unknown[],
  signal?: AbortSignal,
) => Promise<RelayEvent[]>;

export async function parseReadSnapshot(
  raw: unknown,
  viewer: string,
  communityId: string,
  signal?: AbortSignal,
  verifyEvents?: VerifySnapshotEvents,
): Promise<RelayEvent[]> {
  if (
    !record(raw) ||
    raw.read_state_snapshot !== 1 ||
    raw.complete !== true ||
    raw.pubkey !== viewer ||
    raw.community_id !== communityId ||
    typeof raw.snapshot_id !== "string" ||
    !/^[0-9a-f]{64}$/.test(raw.snapshot_id) ||
    !Array.isArray(raw.events) ||
    raw.events.length > READ_SNAPSHOT_EVENTS
  )
    throw new Error("Complete read-state snapshot unavailable or mismatched");
  const coordinates = new Set<string>();
  let totalBytes = 2;
  if (verifyEvents) {
    signal?.throwIfAborted();
    const verified = await verifyEvents(raw.events, signal);
    signal?.throwIfAborted();
    if (verified.length !== raw.events.length)
      throw new Error("Relay supplied a malformed or invalidly signed event");
    for (let i = 0; i < verified.length; i++) {
      signal?.throwIfAborted();
      const event = verified[i];
      if (!event)
        throw new Error("Relay supplied a malformed or invalidly signed event");
      totalBytes += (i > 0 ? 1 : 0) + jsonEventBytes(event);
      if (totalBytes > READ_SNAPSHOT_BYTES)
        throw new Error(
          "Complete read-state snapshot unavailable or mismatched",
        );
      if (event.pubkey !== viewer || event.kind !== 30078)
        throw new Error("Snapshot contains another principal or kind");
      const coordinate = event.tags.find(([name]) => name === "d")?.[1] ?? "";
      if (coordinates.has(coordinate))
        throw new Error("Snapshot contains duplicate coordinates");
      coordinates.add(coordinate);
    }
    return verified;
  }
  const events: RelayEvent[] = [];
  for (let i = 0; i < raw.events.length; i++) {
    signal?.throwIfAborted();
    const event = eventDto(raw.events[i]);
    totalBytes += (i > 0 ? 1 : 0) + jsonEventBytes(event);
    if (totalBytes > READ_SNAPSHOT_BYTES)
      throw new Error("Complete read-state snapshot unavailable or mismatched");
    if (event.pubkey !== viewer || event.kind !== 30078)
      throw new Error("Snapshot contains another principal or kind");
    // The envelope promises current events, never two versions of one address.
    const coordinate = event.tags.find(([name]) => name === "d")?.[1] ?? "";
    if (coordinates.has(coordinate))
      throw new Error("Snapshot contains duplicate coordinates");
    coordinates.add(coordinate);
    events.push(event);
    if ((i + 1) % 64 === 0 && i + 1 < raw.events.length) await yieldToHost();
  }
  signal?.throwIfAborted();
  return events;
}

/** Bound the encoded envelope before JSON parsing, in both browser and broker.
 * Event-array semantics retain their stricter independent 8 MiB budget. */
export async function readSnapshotText(response: Response): Promise<string> {
  if (!response.body) throw new Error("Read-state snapshot body missing");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0,
    text = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > READ_SNAPSHOT_BYTES + 4096)
        throw new Error("Read-state snapshot response exceeds capacity");
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
