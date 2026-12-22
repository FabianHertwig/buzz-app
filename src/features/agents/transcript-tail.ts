// Incremental JSONL reads for harness usage. The host verifies the entire
// consumed prefix before returning new bytes, including changes in the middle.
import { bytesToHex } from "@noble/hashes/utils.js";
import type { HostFilePage } from "../host/service";

/** Fall back to the whole-file path when more than one page was appended. */
const PAGE = 8 << 20;

type Tail<S> = Readonly<{ end: number; hash: string; state: S }>;

export type TranscriptTails<S> = Map<string, { tail?: Tail<S> }>;

type GrowingFile<S> = Readonly<{
  readPage?: (
    start: number,
    end: number,
    hash: string,
  ) => Promise<HostFilePage>;
  readWhole: () => Promise<Uint8Array>;
  limit: number;
  unread: () => S;
  /** The reader owns the complete prefix state. A preview of the unfinished
   * line must leave that state intact. */
  readOn: (state: S, text: string, complete: boolean) => S;
}>;

// Only a BOM at the very beginning of the file is ignored.
const decode = (bytes: Uint8Array, at: number) =>
  new TextDecoder("utf-8", { ignoreBOM: at > 0 }).decode(bytes);

async function hashPrefix(bytes: Uint8Array, end: number) {
  const prefix =
    bytes.buffer instanceof ArrayBuffer
      ? new Uint8Array(bytes.buffer, bytes.byteOffset, end)
      : bytes.slice(0, end);
  const hash = await crypto.subtle.digest("SHA-256", prefix);
  return bytesToHex(new Uint8Array(hash));
}

export async function readGrowing<S>(
  stops: TranscriptTails<S>,
  key: string,
  file: GrowingFile<S>,
) {
  const tail = stops.get(key)?.tail;
  const entry: { tail?: Tail<S> } = {};
  stops.set(key, entry);
  try {
    const page =
      tail &&
      (await file
        .readPage?.(tail.end, tail.end + PAGE, tail.hash)
        .catch(() => undefined));
    const append =
      tail &&
      page?.prefixSha256 &&
      page.size <= file.limit &&
      page.size === tail.end + page.bytes.length
        ? page
        : undefined;
    const bytes = append?.bytes ?? (await file.readWhole());
    const start = append && tail ? tail.end : 0;
    const end = bytes.lastIndexOf(10) + 1;
    const state = append && tail ? tail.state : file.unread();
    const complete = end
      ? file.readOn(state, decode(bytes.subarray(0, end), start), true)
      : state;
    const rest = decode(bytes.subarray(end), start + end);
    const result = rest.trim() ? file.readOn(complete, rest, false) : complete;
    if (file.readPage && stops.get(key) === entry) {
      const hash = append?.prefixSha256 ?? (await hashPrefix(bytes, end));
      if (stops.get(key) === entry)
        entry.tail = { end: start + end, hash, state: complete };
    }
    return result;
  } finally {
    if (!entry.tail && stops.get(key) === entry) stops.delete(key);
  }
}
