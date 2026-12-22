import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import {
  avatarAnimationPlayback,
  playsAsAvatarAnimation,
} from "./avatar-animation";
import { ANIMATION_MAX } from "../relay/video-preparation";
import { pngChunks, webpChunks } from "../messages/image-metadata";

const fixture = (extension: string) =>
  new Uint8Array(
    readFileSync(
      new URL(
        `../../../tests/fixtures/attachment-media/animated.${extension}`,
        import.meta.url,
      ),
    ),
  );
const join = (...parts: Uint8Array[]) => {
  const result = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    result.set(p, offset);
    offset += p.length;
  }
  return result;
};
const view = (b: Uint8Array) =>
  new DataView(b.buffer, b.byteOffset, b.byteLength);
/** Whether the shared check lets an animation play. */
const avatarAnimationFits = async (
  ...args: Parameters<typeof avatarAnimationPlayback>
) => !!(await avatarAnimationPlayback(...args));

it.each(["gif", "webp", "png"])(
  "accepts the existing real %s animation bytes",
  (ext) => {
    expect(playsAsAvatarAnimation(fixture(ext))).toBe(true);
  },
);

it.each(["gif", "webp", "png"])(
  "rejects %s canvas dimensions before decoding",
  (ext) => {
    const bytes = fixture(ext);
    if (ext === "gif") view(bytes).setUint16(6, 513, true);
    else if (ext === "png") view(bytes).setUint32(16, 513);
    else {
      const header = webpChunks(bytes)[0]?.payload;
      if (!header) throw new Error("Missing fixture header");
      header.set([0, 2, 0], 4); // width is stored minus one.
    }
    expect(playsAsAvatarAnimation(bytes)).toBe(false);
  },
);

function riff(kind: string, payload: Uint8Array) {
  const result = new Uint8Array(8 + payload.length + (payload.length & 1));
  result.set(new TextEncoder().encode(kind));
  view(result).setUint32(4, payload.length, true);
  result.set(payload, 8);
  return result;
}
function webpFrames(
  count: number,
  edge = 32,
  codec = "VP8L",
  encodedEdge = edge,
  durationMs = 0,
) {
  const head = new Uint8Array(10);
  head[0] = 2;
  for (const at of [4, 7]) head.set([(edge - 1) & 255, (edge - 1) >> 8, 0], at);
  const frame = new Uint8Array(16);
  for (const at of [6, 9])
    frame.set([(edge - 1) & 255, (edge - 1) >> 8, 0], at);
  frame.set([durationMs & 255, (durationMs >> 8) & 255, durationMs >> 16], 12);
  const image = new Uint8Array(codec === "VP8L" ? 5 : 10);
  if (codec === "VP8L") {
    image[0] = 0x2f;
    view(image).setUint32(
      1,
      (encodedEdge - 1) | ((encodedEdge - 1) << 14),
      true,
    );
  } else {
    image.set([0x9d, 1, 0x2a], 3);
    view(image).setUint16(6, encodedEdge, true);
    view(image).setUint16(8, encodedEdge, true);
  }
  const output = join(
    new TextEncoder().encode("RIFF0000WEBP"),
    riff("VP8X", head),
    riff("ANIM", new Uint8Array(6)),
    ...Array.from({ length: count }, () =>
      riff("ANMF", join(frame, riff(codec, image))),
    ),
  );
  view(output).setUint32(4, output.length - 8, true);
  return output;
}

it.each(["VP8L", "VP8 "])(
  "rejects oversized encoded %s frames behind a small rectangle",
  (codec) => {
    expect(playsAsAvatarAnimation(webpFrames(2, 32, codec))).toBe(true);
    expect(playsAsAvatarAnimation(webpFrames(2, 32, codec, 513))).toBe(false);
  },
);

it("bounds a WebP's actual frames by combined canvas storage", () => {
  expect(playsAsAvatarAnimation(webpFrames(96, 400))).toBe(true);
  expect(playsAsAvatarAnimation(webpFrames(64, 512))).toBe(true);
  expect(playsAsAvatarAnimation(webpFrames(65, 512))).toBe(false);
});

it("cross-checks APNG's declared frames and rejects out-of-canvas frames", () => {
  const bytes = fixture("png");
  const chunks = pngChunks(bytes);
  const control = chunks.find((c) => c.kind === "acTL")?.payload;
  if (!control) throw new Error("Missing fixture animation control");
  view(control).setUint32(0, 1);
  expect(playsAsAvatarAnimation(bytes)).toBe(false);
  view(control).setUint32(0, chunks.filter((c) => c.kind === "fcTL").length);
  const frame = chunks.find((c) => c.kind === "fcTL")?.payload;
  if (!frame) throw new Error("Missing fixture frame control");
  view(frame).setUint32(12, 512);
  expect(playsAsAvatarAnimation(bytes)).toBe(false);
});

it("counts GIF image descriptors and rejects truncated sub-blocks", () => {
  // A 512 × 512 canvas has room for 64 frames.
  const head = new Uint8Array([71, 73, 70, 56, 57, 97, 0, 2, 0, 2, 0, 0, 0]);
  const frame = new Uint8Array([44, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 68, 1, 0]);
  const gif = (count: number, last = frame) =>
    join(
      head,
      ...Array.from({ length: count - 1 }, () => frame),
      last,
      new Uint8Array([59]),
    );
  expect(playsAsAvatarAnimation(gif(64))).toBe(true);
  expect(playsAsAvatarAnimation(gif(65))).toBe(false);
  expect(playsAsAvatarAnimation(gif(2, frame.slice(0, -1)))).toBe(false);
  // A frame past the logical screen grows the canvas, as decoders do.
  const small = new Uint8Array([71, 73, 70, 56, 57, 97, 10, 0, 10, 0, 0, 0, 0]);
  const overhang = new Uint8Array([
    44, 8, 0, 0, 0, 4, 0, 10, 0, 0, 2, 2, 68, 1, 0,
  ]);
  expect(
    playsAsAvatarAnimation(join(small, frame, overhang, new Uint8Array([59]))),
  ).toBe(true);
});

it("caps frames at 300 however small the canvas, and stops reading at too many chunks", () => {
  expect(playsAsAvatarAnimation(webpFrames(300, 1))).toBe(true);
  expect(playsAsAvatarAnimation(webpFrames(301, 1))).toBe(false);
  const head = new Uint8Array([71, 73, 70, 56, 57, 97, 1, 0, 1, 0, 0, 0, 0]);
  const frame = new Uint8Array([44, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 68, 1, 0]);
  const gif = (count: number) =>
    join(
      head,
      ...Array.from({ length: count }, () => frame),
      new Uint8Array([59]),
    );
  expect(playsAsAvatarAnimation(gif(300))).toBe(true);
  expect(playsAsAvatarAnimation(gif(301))).toBe(false);
  // Thousands of empty chunks between two frames.
  const junk = (count: number) => {
    const frames = webpFrames(2);
    const output = join(
      frames,
      ...Array.from({ length: count }, () => riff("JUNK", new Uint8Array())),
    );
    view(output).setUint32(4, output.length - 8, true);
    return output;
  };
  expect(playsAsAvatarAnimation(junk(100))).toBe(true);
  expect(playsAsAvatarAnimation(junk(5000))).toBe(false);
});

it("counts chunks inside a WebP frame toward the limit", () => {
  const padded = (count: number) => {
    const chunks = webpChunks(webpFrames(2));
    const frame = chunks.find((chunk) => chunk.kind === "ANMF");
    if (!frame) throw new Error("Missing fixture frame");
    const inner = riff(
      "ANMF",
      join(
        frame.payload,
        ...Array.from({ length: count }, () => riff("JUNK", new Uint8Array())),
      ),
    );
    const output = join(
      new TextEncoder().encode("RIFF0000WEBP"),
      ...chunks.map((chunk) => (chunk === frame ? inner : chunk.raw)),
    );
    view(output).setUint32(4, output.length - 8, true);
    return output;
  };
  expect(playsAsAvatarAnimation(padded(100))).toBe(true);
  expect(playsAsAvatarAnimation(padded(5000))).toBe(false);
});

it("uses the first range to skip still WebPs and oversized avatars", async () => {
  const still = new Uint8Array(
    readFileSync(
      new URL(
        "../../../tests/fixtures/attachment-media/profile.webp",
        import.meta.url,
      ),
    ),
  ); // VP8X without its animation flag.
  const simple = still.slice();
  simple.set(new TextEncoder().encode("VP8L"), 12);
  const animated = fixture("gif");
  const sources = {
    "/example/still.webp": {
      bytes: still,
      size: still.length,
      type: "image/webp",
    },
    "/example/simple.webp": {
      bytes: simple,
      size: simple.length,
      type: "image/webp",
    },
    "/example/oversized.gif": {
      bytes: animated,
      size: ANIMATION_MAX + 1,
      type: "image/gif",
    },
    "/example/animated.gif": {
      bytes: animated,
      size: animated.length,
      type: "image/gif",
    },
  } as const;
  const ranges = new Map<string, number[]>();
  vi.stubGlobal(
    "fetch",
    async (source: keyof typeof sources, init: RequestInit) => {
      const end = Number(new Headers(init.headers).get("range")?.split("-")[1]);
      const { bytes, size } = sources[source];
      const requests = ranges.get(source) ?? [];
      requests.push(end);
      ranges.set(source, requests);
      return new Response(bytes.slice(0, end + 1), {
        status: 206,
        headers: {
          "Content-Range": `bytes 0-${Math.min(end, size - 1)}/${size}`,
        },
      });
    },
  );
  try {
    for (const source of Object.keys(sources) as (keyof typeof sources)[]) {
      expect(
        await avatarAnimationFits(
          source,
          sources[source].type,
          new AbortController().signal,
        ),
      ).toBe(source === "/example/animated.gif");
      const requests = ranges.get(source) ?? [];
      expect(requests[0]).toBe(29);
      expect(requests).toHaveLength(source === "/example/animated.gif" ? 2 : 1);
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

it("waits for desktop's whole-range response before watching for a stall", async () => {
  vi.useFakeTimers();
  const gif = fixture("gif");
  const relay = (name: string) =>
    `https://relay.example/media/${name.repeat(64)}.gif`;
  // Desktop's scheme answers once Rust holds the whole range; a browser
  // response that sends nothing for as long has stalled.
  const desktop = `buzz-media://localhost/${encodeURIComponent(relay("9"))}`;
  const browser = relay("8");
  vi.stubGlobal(
    "fetch",
    (_: string, init: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        const answer = setTimeout(() => resolve(new Response(gif)), 15_000);
        init.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(answer);
            reject(init.signal?.reason);
          },
          { once: true },
        );
      }),
  );
  try {
    const checks = Promise.allSettled(
      [desktop, browser].map((source) =>
        avatarAnimationFits(source, "image/gif", new AbortController().signal),
      ),
    );
    await vi.advanceTimersByTimeAsync(15_000);
    const [native, web] = await checks;
    expect(native).toEqual({ status: "fulfilled", value: true });
    expect(web?.status).toBe("rejected");
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it("checks one URL saved as two types separately", async () => {
  const gif = fixture("gif");
  vi.stubGlobal("fetch", async (_: string, init: RequestInit) => {
    const end = Number(new Headers(init.headers).get("range")?.split("-")[1]);
    return new Response(gif.slice(0, end + 1), {
      status: 206,
      headers: {
        "Content-Range": `bytes 0-${Math.min(end, gif.length - 1)}/${gif.length}`,
      },
    });
  });
  try {
    const source = "/example/saved-twice";
    const signal = new AbortController().signal;
    expect(await avatarAnimationFits(source, "image/webp", signal)).toBe(false);
    expect(await avatarAnimationFits(source, "image/gif", signal)).toBe(true);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("frees a desktop check slot whose response never arrives", async () => {
  vi.useFakeTimers();
  const gif = fixture("gif");
  const desktop = (name: string) =>
    `buzz-media://localhost/${encodeURIComponent(
      `https://relay.example/media/${name.repeat(64)}.gif`,
    )}`;
  const stalled = desktop("5");
  const alsoStalled = desktop("6");
  const healthy = desktop("7");
  const requested: string[] = [];
  vi.stubGlobal(
    "fetch",
    (source: string, init: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        requested.push(source);
        if (source === healthy) resolve(new Response(gif));
        init.signal?.addEventListener(
          "abort",
          () => reject(init.signal?.reason),
          { once: true },
        );
      }),
  );
  try {
    const checks = Promise.allSettled(
      [stalled, alsoStalled, healthy].map((source) =>
        avatarAnimationFits(source, undefined, new AbortController().signal),
      ),
    );
    await vi.advanceTimersByTimeAsync(10_000);
    // Both slots wait on desktop, which may still be downloading.
    expect(requested).not.toContain(healthy);
    await vi.advanceTimersByTimeAsync(60_000);
    const [first, second, third] = await checks;
    expect(first?.status).toBe("rejected");
    expect(second?.status).toBe("rejected");
    expect(third).toEqual({ status: "fulfilled", value: true });
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it("frees a check slot from a relay that trickles bytes, after two minutes in all", async () => {
  vi.useFakeTimers();
  const gif = fixture("gif");
  const relay = (name: string) =>
    `https://relay.example/media/${name.repeat(64)}.gif`;
  const slow = [relay("a"), relay("b")];
  const healthy = relay("c");
  const requested: string[] = [];
  vi.stubGlobal("fetch", (source: string, init: RequestInit) => {
    requested.push(source);
    if (source === healthy) return Promise.resolve(new Response(gif));
    // One byte every 9 s: never a 10 s stall, never finished.
    let sending: ReturnType<typeof setInterval> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        sending = setInterval(() => stream.enqueue(new Uint8Array(1)), 9_000);
        init.signal?.addEventListener(
          "abort",
          () => {
            clearInterval(sending);
            stream.error(init.signal?.reason);
          },
          { once: true },
        );
      },
      cancel: () => clearInterval(sending),
    });
    return Promise.resolve(new Response(body));
  });
  try {
    const checks = Promise.allSettled(
      [...slow, healthy].map((source) =>
        avatarAnimationFits(source, undefined, new AbortController().signal),
      ),
    );
    await vi.advanceTimersByTimeAsync(110_000);
    expect(requested).not.toContain(healthy);
    await vi.advanceTimersByTimeAsync(10_000);
    const [first, second, third] = await checks;
    expect(first?.status).toBe("rejected");
    expect(second?.status).toBe("rejected");
    expect(third).toEqual({ status: "fulfilled", value: true });
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it("leaves the queue when a waiting check is cancelled, so it never takes a slot", async () => {
  const gif = fixture("gif");
  const relay = (name: string) =>
    `https://relay.example/media/${name.repeat(64)}.gif`;
  const held = new Map<string, () => void>();
  const requested: string[] = [];
  vi.stubGlobal(
    "fetch",
    (source: string) =>
      new Promise<Response>((resolve) => {
        requested.push(source);
        held.set(source, () => resolve(new Response(gif)));
      }),
  );
  const check = (source: string, signal = new AbortController().signal) =>
    avatarAnimationFits(source, undefined, signal);
  try {
    const running = [check(relay("d")), check(relay("e"))];
    await vi.waitFor(() => expect(requested).toHaveLength(2));
    const cancel = new AbortController();
    const queued = check(relay("f"), cancel.signal);
    cancel.abort();
    await expect(queued).rejects.toBeDefined();
    for (const answer of held.values()) answer();
    await Promise.all(running);
    // Both slots are free again: two new checks start at once.
    const next = [check(relay("1")), check(relay("2"))];
    await vi.waitFor(() =>
      expect(requested).toEqual([
        relay("d"),
        relay("e"),
        relay("1"),
        relay("2"),
      ]),
    );
    held.get(relay("1"))?.();
    held.get(relay("2"))?.();
    expect(await Promise.all(next)).toEqual([true, true]);
  } finally {
    vi.unstubAllGlobals();
  }
});

/** How long a checked animation plays, from its own frame delays. */
async function playMs(bytes: Uint8Array) {
  vi.stubGlobal("fetch", async () => new Response(bytes.slice()));
  try {
    const playback = await avatarAnimationPlayback(
      `/example/${Math.random()}`,
      undefined,
      new AbortController().signal,
    );
    return playback?.playMs;
  } finally {
    vi.unstubAllGlobals();
  }
}

it("plays whole loops for about 2.5 seconds, and never past 5", async () => {
  const head = new Uint8Array([71, 73, 70, 56, 57, 97, 2, 0, 2, 0, 0, 0, 0]);
  const image = new Uint8Array([44, 0, 0, 0, 0, 2, 0, 2, 0, 0, 2, 2, 68, 1, 0]);
  // Each frame's delay, in hundredths of a second.
  const gif = (...delays: number[]) =>
    join(
      head,
      ...delays.flatMap((delay) => [
        new Uint8Array([33, 249, 4, 0, delay & 255, delay >> 8, 0, 0]),
        image,
      ]),
      new Uint8Array([59]),
    );
  // A 1.2 s loop plays twice.
  expect(await playMs(gif(30, 30, 30, 30))).toBe(2400);
  // Browsers show unset delays for 100 ms, so a 0.4 s flicker plays six times.
  expect(await playMs(gif(0, 0, 0, 0))).toBe(2400);
  // A loop near the target plays once, whole.
  expect(await playMs(gif(200, 200))).toBe(4000);
  // A long loop stops at 5 s.
  expect(await playMs(gif(300, 300))).toBe(5000);
});

it("reads a WebP's and an APNG's own frame durations", async () => {
  // Two 700 ms WebP frames: a 1.4 s loop plays twice.
  expect(await playMs(webpFrames(2, 32, "VP8L", 32, 700))).toBe(2800);
  // Each APNG frame shows for delay_num / delay_den seconds: 3/4 s for each
  // of the fixture's two frames, a 1.5 s loop that plays twice.
  const bytes = fixture("png");
  for (const { kind, payload } of pngChunks(bytes)) {
    if (kind !== "fcTL") continue;
    view(payload).setUint16(20, 3);
    view(payload).setUint16(22, 4);
  }
  expect(await playMs(bytes)).toBe(3000);
});
