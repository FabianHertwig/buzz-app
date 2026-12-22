import {
  pngChunks,
  TooManyChunks,
  webpChunks,
} from "../messages/image-metadata";
import { isNativeMediaSource } from "../messages/attachment-source";
import { imageType } from "../relay/attachment-limits";
import { ANIMATION_MAX } from "../relay/video-preparation";

/** The one playback budget: what an upload must meet to animate, and what an
 * avatar's animation must meet before it plays. Frames may depend on earlier
 * ones, so it budgets a full canvas per frame. */
export function fitsAvatarAnimation(
  width: number,
  height: number,
  frames: number,
  bytes: number,
) {
  return (
    width > 0 &&
    height > 0 &&
    width <= 512 &&
    height <= 512 &&
    width * height * frames <= 16_777_216 &&
    bytes <= ANIMATION_MAX
  );
}

/** Most frames an avatar animation may have, however small its canvas: each
 * play decodes them all on the main thread. */
export const AVATAR_ANIMATION_FRAMES_MAX = 300;
// Chunks or blocks read before giving up: a few per frame, plus metadata.
const PARTS_MAX = 4096;

const invalid = () => new Error("Avatar animation is malformed.");
/** A well-formed animation over the playback budget. */
class OverBudget extends Error {
  constructor() {
    super("Avatar animation exceeds playback limits.");
  }
}
const overBudget = () => new OverBudget();
const view = (b: Uint8Array) =>
  new DataView(b.buffer, b.byteOffset, b.byteLength);
const u24 = (b: Uint8Array, at: number) => {
  if (at + 3 > b.length) throw invalid();
  return view(b).getUint16(at, true) + (b[at + 2] ?? 0) * 65536;
};

// Browsers show a frame of 10 ms or less for 100 ms.
const frameMs = (delay: number) => (delay > 10 ? delay : 100);

/** Inspect compressed containers before handing any bytes to an image decoder.
 * The frame-pixel budget estimates RGBA storage, not total decoder memory.
 * Returns how long one loop lasts. */
function inspectAvatarAnimation(bytes: Uint8Array): number {
  if (!bytes.length) throw invalid();
  if (bytes.length > ANIMATION_MAX) throw overBudget();
  const type = imageType(bytes);
  const v = view(bytes);
  let width = 0;
  let height = 0;
  let frames = 0;
  let poster = 0;
  let loopMs = 0;
  function canvas(w: number, h: number) {
    if (!w || !h) throw invalid();
    if (!fitsAvatarAnimation(w, h, 1, bytes.length)) throw overBudget();
    width = w;
    height = h;
  }
  function frame(w: number, h: number, x = 0, y = 0, grow = false) {
    if (!w || !h) throw invalid();
    if (grow) {
      // GIF decoders grow the canvas to fit a frame past the logical screen,
      // as readGif does, so budget the grown canvas instead of rejecting it.
      width = Math.max(width, x + w);
      height = Math.max(height, y + h);
    } else if (x + w > width || y + h > height) throw invalid();
    if (++frames > AVATAR_ANIMATION_FRAMES_MAX) throw overBudget();
    if (!fitsAvatarAnimation(width, height, frames + poster, bytes.length))
      throw overBudget();
  }
  if (type === "image/png") {
    const chunks = pngChunks(bytes, PARTS_MAX);
    const head = chunks[0];
    if (head?.kind !== "IHDR" || head.payload.length !== 13) throw invalid();
    canvas(view(head.payload).getUint32(0), view(head.payload).getUint32(4));
    const controls = chunks.filter((c) => c.kind === "acTL");
    if (controls.length !== 1 || controls[0]?.payload.length !== 8)
      throw invalid();
    // A default image before the first frame's control is a poster of its own,
    // so budget it too.
    const kinds = chunks.map(({ kind }) => kind);
    if (kinds.indexOf("IDAT") < kinds.indexOf("fcTL")) poster = 1;
    for (const { kind, payload } of chunks) {
      if (kind !== "fcTL") continue;
      if (payload.length !== 26) throw invalid();
      const f = view(payload);
      frame(f.getUint32(4), f.getUint32(8), f.getUint32(12), f.getUint32(16));
      // The delay is a fraction of a second; a zero denominator means 100.
      loopMs += frameMs((f.getUint16(20) / (f.getUint16(22) || 100)) * 1000);
    }
    if (view(controls[0].payload).getUint32(0) !== frames) throw invalid();
  } else if (type === "image/webp") {
    const chunks = webpChunks(bytes, PARTS_MAX);
    const head = chunks[0];
    if (head?.kind !== "VP8X" || head.payload.length !== 10) throw invalid();
    if (!((head.payload[0] ?? 0) & 2)) throw invalid();
    canvas(u24(head.payload, 4) + 1, u24(head.payload, 7) + 1);
    // Chunks inside frames count too. Encoders write some, such as a color
    // profile, that a player skips.
    let parts = chunks.length;
    for (const { kind, payload } of chunks) {
      if (kind !== "ANMF") continue;
      if (payload.length < 16) throw invalid();
      const w = u24(payload, 6) + 1;
      const h = u24(payload, 9) + 1;
      frame(w, h, u24(payload, 0) * 2, u24(payload, 3) * 2);
      loopMs += frameMs(u24(payload, 12));
      // Check the encoded frame too: a small ANMF rectangle must not disguise
      // a larger VP8/VP8L image from the decoder.
      let images = 0;
      for (let at = 16; at < payload.length; ) {
        if (++parts > PARTS_MAX) throw overBudget();
        if (at + 8 > payload.length) throw invalid();
        const length = view(payload).getUint32(at + 4, true);
        const end = at + 8 + length;
        if (end + (length & 1) > payload.length) throw invalid();
        const kind = String.fromCharCode(...payload.subarray(at, at + 4));
        const data = payload.subarray(at + 8, end);
        if (kind === "VP8L") {
          if (data.length < 5 || data[0] !== 0x2f) throw invalid();
          const bits = view(data).getUint32(1, true);
          if ((bits & 0x3fff) + 1 !== w || ((bits >>> 14) & 0x3fff) + 1 !== h)
            throw invalid();
          images++;
        } else if (kind === "VP8 ") {
          if (
            data.length < 10 ||
            data[3] !== 0x9d ||
            data[4] !== 1 ||
            data[5] !== 0x2a
          )
            throw invalid();
          if (
            (view(data).getUint16(6, true) & 0x3fff) !== w ||
            (view(data).getUint16(8, true) & 0x3fff) !== h
          )
            throw invalid();
          images++;
        }
        at = end + (length & 1);
      }
      if (images !== 1) throw invalid();
    }
  } else if (type === "image/gif") {
    if (bytes.length < 13) throw invalid();
    canvas(v.getUint16(6, true), v.getUint16(8, true));
    const table = (packed: number) =>
      packed & 0x80 ? 3 << ((packed & 7) + 1) : 0;
    let at = 13 + table(bytes[10] ?? 0);
    let ended = false;
    // A Graphic Control Extension sets the delay of the image after it.
    let delay = 0;
    let blocks = 0;
    while (at < bytes.length) {
      if (++blocks > PARTS_MAX) throw overBudget();
      const block = bytes[at++];
      if (block === 0x3b) {
        ended = true;
        break;
      }
      if (block === 0x2c) {
        if (at + 9 > bytes.length) throw invalid();
        frame(
          v.getUint16(at + 4, true),
          v.getUint16(at + 6, true),
          v.getUint16(at, true),
          v.getUint16(at + 2, true),
          true,
        );
        loopMs += frameMs(delay);
        delay = 0;
        at += 9 + table(bytes[at + 8] ?? 0);
        // The LZW minimum code size precedes the image sub-blocks.
        if (at >= bytes.length) throw invalid();
        at++;
      } else if (block === 0x21) {
        if (at >= bytes.length) throw invalid();
        // Centiseconds, after the label, block size and packed byte.
        if (bytes[at] === 0xf9 && at + 5 <= bytes.length)
          delay = v.getUint16(at + 3, true) * 10;
        at++;
      } else throw invalid();
      for (;;) {
        if (at >= bytes.length) throw invalid();
        const length = bytes[at++] ?? 0;
        if (!length) break;
        at += length;
        if (at > bytes.length) throw invalid();
      }
    }
    if (!ended) throw invalid();
  } else throw invalid();
  // One frame is a still: the thumbnail already shows it.
  if (frames < 2) throw invalid();
  return loopMs;
}

// One play: whole loops for about this long, and never longer than the cap,
// which is the longest motion that needs no pause control.
const PLAY_MS = 2500;
const PLAY_MAX_MS = 5000;

/** How long one play of an animation lasts: whole loops for about 2.5 s, or
 * 5 s of a longer loop, or of one that doesn't say how long it is. */
export function avatarPlayMs(loopMs: number) {
  if (!(loopMs > 0 && loopMs < PLAY_MAX_MS)) return PLAY_MAX_MS;
  const loops = Math.min(
    Math.max(1, Math.round(PLAY_MS / loopMs)),
    Math.floor(PLAY_MAX_MS / loopMs),
  );
  return loops * loopMs;
}

/** An animation that passed the playback check: its bytes, so each play opens
 * its own copy at frame one without downloading it again, and how long a play
 * lasts. */
export type AvatarAnimationPlayback = Readonly<{ blob: Blob; playMs: number }>;

/** The playback for these bytes, or undefined if they don't fit the budget. */
function playback(
  bytes: Uint8Array<ArrayBuffer>,
): AvatarAnimationPlayback | undefined {
  try {
    const playMs = avatarPlayMs(inspectAvatarAnimation(bytes));
    return {
      blob: new Blob([bytes], { type: imageType(bytes) ?? "" }),
      playMs,
    };
  } catch {
    return undefined;
  }
}

/** Whether these bytes are a GIF, WebP or APNG animation within the playback
 * budget, read from its container without decoding it: `too-large` when a
 * well-formed one is over the budget, `malformed` when it can't be read. */
export function avatarAnimationFit(
  bytes: Uint8Array,
): "plays" | "too-large" | "malformed" {
  try {
    inspectAvatarAnimation(bytes);
    return "plays";
  } catch (reason) {
    return reason instanceof OverBudget || reason instanceof TooManyChunks
      ? "too-large"
      : "malformed";
  }
}

export const playsAsAvatarAnimation = (bytes: Uint8Array) =>
  avatarAnimationFit(bytes) === "plays";

// Animations checked against the playback budget: the latest few that can't
// play, by type and source, and checks in flight. A check nobody waits on any
// more is cancelled. No bytes are kept here: each mounted avatar holds its own
// for replays, and a new one reads the file again through the community's
// media access, whose cache Clear Cache and leaving a community purge.
type Verdict = AvatarAnimationPlayback | undefined;
const STILLS_KEPT = 200;
const stills = new Set<string>();
const checking = new Map<
  string,
  { verdict: Promise<Verdict>; waiting: number; cancel: AbortController }
>();

function rememberStill(key: string) {
  stills.delete(key);
  stills.add(key);
  for (const oldest of stills) {
    if (stills.size <= STILLS_KEPT) break;
    stills.delete(oldest);
  }
}
// Checks download at most this many files at once, so a page of animated
// avatars doesn't fetch them all together.
const CHECKS_AT_ONCE = 2;
let checksRunning = 0;
const checksQueued: (() => void)[] = [];

function checkSlot(signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const start = () => {
      signal.removeEventListener("abort", leave);
      checksRunning++;
      resolve();
    };
    const leave = () => {
      checksQueued.splice(checksQueued.indexOf(start), 1);
      reject(signal.reason);
    };
    if (checksRunning < CHECKS_AT_ONCE) {
      start();
    } else {
      checksQueued.push(start);
      signal.addEventListener("abort", leave, { once: true });
    }
  });
}

function freeCheckSlot() {
  checksRunning--;
  checksQueued.shift()?.();
}

type SavedAnimationType = "image/gif" | "image/webp";
// RIFF form header, VP8X chunk header and its 10-byte payload.
const SAVED_ANIMATION_HEADER = 30;
const CHECK_STALL_MS = 10_000;
// Desktop answers a range only once Rust holds all of it: 3.5 MiB at about
// 0.5 Mbit/s. A check waiting longer gives up its slot; the 1 MiB blocks Rust
// already fetched stay cached, so the next attempt picks up from them.
const NATIVE_ANSWER_MS = 60_000;
// However steadily a file trickles in, a check gives up its slot after this
// long, so slow relays can't hold both slots for every other community. Long
// enough for a slow but working connection to finish.
const CHECK_TOTAL_MS = 120_000;

function couldBeSavedAnimation(header: Uint8Array, type: SavedAnimationType) {
  if (imageType(header) !== type) return false;
  if (type === "image/gif") {
    const gif = view(header);
    return fitsAvatarAnimation(
      gif.getUint16(6, true),
      gif.getUint16(8, true),
      1,
      0,
    );
  }
  return (
    String.fromCharCode(...header.subarray(12, 16)) === "VP8X" &&
    view(header).getUint32(16, true) === 10 &&
    Boolean((header[20] ?? 0) & 2) &&
    fitsAvatarAnimation(u24(header, 24) + 1, u24(header, 27) + 1, 1, 0)
  );
}

async function readAnimationRange(
  source: string,
  end: number,
  type: SavedAnimationType | undefined,
  signal: AbortSignal,
  progress: () => void,
  requesting: () => void,
) {
  requesting();
  const response = await fetch(source, {
    headers: { Range: `bytes=0-${end}` },
    signal,
  });
  if ((response.status !== 200 && response.status !== 206) || !response.body)
    throw new Error(`Avatar animation ${response.status}`);
  progress();
  const partial = response.status === 206;
  const size = Number(
    partial
      ? response.headers.get("content-range")?.split("/")[1]
      : response.headers.get("content-length"),
  );
  if (size > ANIMATION_MAX) {
    void response.body.cancel().catch(() => {});
    return;
  }

  // A server that ignores Range can still tell us it's a still image as
  // soon as the header arrives, or supply the whole candidate in one read.
  const header = type && new Uint8Array(SAVED_ANIMATION_HEADER);
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value.length) continue;
    progress();
    const next = length + value.length;
    if (next > ANIMATION_MAX) {
      void reader.cancel().catch(() => {});
      return;
    }
    if (type && header && length < header.length) {
      header.set(value.subarray(0, header.length - length), length);
      if (next >= header.length && !couldBeSavedAnimation(header, type)) {
        void reader.cancel().catch(() => {});
        return;
      }
    }
    parts.push(value);
    length = next;
  }
  const bytes = new Uint8Array(new ArrayBuffer(length));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  // Some hosts cannot expose Content-Range. In that case the probe only
  // rules out stills, and the full bounded request is the playback check.
  return { bytes, complete: !partial || length === size };
}

async function readAnimationPlayback(
  source: string,
  type: SavedAnimationType | undefined,
  signal: AbortSignal,
): Promise<Verdict> {
  await checkSlot(signal);
  const timeout = new AbortController();
  const deadline = setTimeout(() => timeout.abort(), CHECK_TOTAL_MS);
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Release stalled checks without penalizing a download that keeps moving.
  const progress = () => {
    clearTimeout(timer);
    timer = setTimeout(() => timeout.abort(), CHECK_STALL_MS);
  };
  // Desktop's media scheme shows no progress until its response, so a request
  // there gets one longer deadline to answer instead of the stall timer.
  const native = isNativeMediaSource(source);
  const requesting = () => {
    if (!native) return progress();
    clearTimeout(timer);
    timer = setTimeout(() => timeout.abort(), NATIVE_ANSWER_MS);
  };
  try {
    const readSignal = AbortSignal.any([signal, timeout.signal]);
    readSignal.throwIfAborted();
    if (type) {
      const head = await readAnimationRange(
        source,
        SAVED_ANIMATION_HEADER - 1,
        type,
        readSignal,
        progress,
        requesting,
      );
      if (!head) return undefined;
      if (head.complete)
        return imageType(head.bytes) === type
          ? playback(head.bytes)
          : undefined;
    }
    // Include one byte over the budget so a large response can't pass as a
    // truncated animation when the host does not expose the total size.
    const full = await readAnimationRange(
      source,
      ANIMATION_MAX,
      type,
      readSignal,
      progress,
      requesting,
    );
    return full && (!type || imageType(full.bytes) === type)
      ? playback(full.bytes)
      : undefined;
  } finally {
    clearTimeout(timer);
    clearTimeout(deadline);
    freeCheckSlot();
  }
}

/** An avatar's animation if it plays, with one shared check per source:
 * undefined when it stays still. It rejects if the check fails, or if `signal`
 * aborts first. */
export function avatarAnimationPlayback(
  source: string,
  type: SavedAnimationType | undefined,
  signal: AbortSignal,
): Promise<Verdict> {
  if (signal.aborted) return Promise.reject(signal.reason);
  // The saved type decides how the bytes are read, so the same URL saved as
  // another type gets its own check.
  const key = `${type ?? ""} ${source}`;
  if (stills.has(key)) return Promise.resolve(undefined);
  let check = checking.get(key);
  if (!check) {
    const cancel = new AbortController();
    const verdict = readAnimationPlayback(source, type, cancel.signal);
    const entry = { verdict, waiting: 0, cancel };
    checking.set(key, entry);
    void verdict
      .then(
        (verdict) => {
          if (!verdict) rememberStill(key);
        },
        () => {
          // Not remembered: the next attempt asks again.
        },
      )
      .then(() => {
        if (checking.get(key) === entry) checking.delete(key);
      });
    check = entry;
  }
  const shared = check;
  shared.waiting++;
  return new Promise((resolve, reject) => {
    let joined = true;
    const leave = () => {
      joined = false;
      if (--shared.waiting === 0) {
        shared.cancel.abort();
        if (checking.get(key) === shared) checking.delete(key);
      }
      reject(signal.reason);
    };
    signal.addEventListener("abort", leave, { once: true });
    void shared.verdict.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", leave);
      if (joined) shared.waiting--;
    });
  });
}
