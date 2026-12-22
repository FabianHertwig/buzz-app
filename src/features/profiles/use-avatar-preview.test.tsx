// @vitest-environment jsdom
import { stubAvatarBrowserApis } from "../agents/avatar-testing";
stubAvatarBrowserApis();
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { readFileSync } from "node:fs";
import { URL as FileURL } from "node:url";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import type { ViteDevServer } from "vite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { relayBrokerPlugin } from "../../../browser-host/relay-broker.mjs";
import { keypair } from "../relay/testing";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import { retryFailedImages } from "../../shared/design-system/useReadyImage";
import { AvatarEditor } from "./AvatarEditor";
import { webpChunks } from "../messages/image-metadata";
import { ANIMATION_MAX } from "../relay/video-preparation";
import { useAvatarAnimation, useAvatarPreview } from "./use-avatar-preview";
import { avatarAnimationPlayback } from "./avatar-animation";
import { animateAvatarsPreference } from "./animate-avatars-preference";
import { newAvatarPlay, type AvatarPlayRequest } from "./avatar-play";
import { usePlayWhilePointedAt } from "./use-pointed-play";

const community = "https://unjoined.example";
const picture = `${community}/media/${"a".repeat(64)}.png`;
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function Card({ value, relay }: { value: string; relay: string }) {
  const src = useAvatarPreview(value, relay);
  return <Avatar src={src} alt="Agent" fallback="Agent" />;
}
function preview(kind: "card" | "editor", value = picture, relay = community) {
  return kind === "card" ? (
    <Card value={value} relay={relay} />
  ) : (
    <AvatarEditor
      value={value}
      name="Agent"
      community={relay}
      onChange={() => {}}
    />
  );
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it.each(["card", "editor"] as const)(
  "%s registers a persisted avatar destination on a fresh production broker before exposing its image",
  async (kind) => {
    const identity = keypair();
    const upstream = vi.fn(
      async () =>
        new Response("fixture", { headers: { "Content-Type": "image/png" } }),
    );
    let handler: RequestListener | undefined;
    const server = createServer((req, res) => handler?.(req, res));
    const plugin = relayBrokerPlugin({
      archiveFile: ":memory:",
      identity: () => identity.secret,
      upstreamFetch: upstream,
    });
    await (plugin.configureServer as (s: ViteDevServer) => Promise<void>)({
      httpServer: server,
      config: { logger: { info() {}, error() {} } },
      middlewares: {
        use(cb: RequestListener) {
          handler = cb;
        },
      },
    } as unknown as ViteDevServer);
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const nativeFetch = globalThis.fetch;
    const gate = deferred();
    const started = deferred();
    const brokerUrl = `/api/relay/${encodeURIComponent(community)}/media?url=${encodeURIComponent(picture)}`;
    const requests: string[] = [];
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      requests.push(input);
      if (input.endsWith("/register")) {
        started.resolve();
        await gate.promise;
      }
      return nativeFetch(new URL(input, base), {
        ...init,
        headers: { ...init?.headers, Origin: base },
      });
    });
    try {
      expect((await nativeFetch(`${base}${brokerUrl}`)).status).toBe(400);
      expect(upstream).not.toHaveBeenCalled();
      render(preview(kind), { wrapper: ToastProvider });
      await act(async () => {
        await started.promise;
      });
      expect(document.querySelector("img")).toBeNull();
      await act(async () => {
        gate.resolve();
      });
      await waitFor(() =>
        expect(document.querySelector("img")).toHaveAttribute("src", brokerUrl),
      );
      const response = await nativeFetch(
        `${base}${document.querySelector("img")?.getAttribute("src")}`,
      );
      expect(response.status).toBe(200);
      expect(upstream).toHaveBeenCalledTimes(1);
      expect(requests).toEqual(["/api/relay/register"]); // No session, membership, or discovery dependency.
      const image = document.querySelector("img");
      if (!image) throw new Error("Registered avatar did not mount");
      fireEvent.load(image);
      expect(document.querySelector("img")).toHaveAttribute(
        "data-loaded",
        "true",
      );
      if (kind === "editor") {
        fireEvent.click(screen.getByRole("button", { name: "Edit avatar" }));
        const artwork = await screen.findByRole("img", {
          name: "Avatar preview",
        });
        await waitFor(() =>
          expect(artwork.querySelector("img")).toHaveAttribute(
            "src",
            brokerUrl,
          ),
        );
      }
    } finally {
      gate.resolve();
      cleanup();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  },
);

it("retires registration on destination change and unmount, ignoring late completion", async () => {
  const gates = [deferred(), deferred()] as const;
  const signals: AbortSignal[] = [];
  const fetcher = vi.fn(async (_input: string, init?: RequestInit) => {
    const index = signals.length;
    signals.push(init?.signal as AbortSignal);
    const gate = gates[index];
    if (!gate) throw new Error("Unexpected extra registration");
    await gate.promise;
    return Response.json({});
  });
  vi.stubGlobal("fetch", fetcher);
  const view = render(preview("card"));
  await waitFor(() => expect(signals).toHaveLength(1));
  view.rerender(
    preview(
      "card",
      `https://second.example/media/${"b".repeat(64)}.png`,
      "https://second.example",
    ),
  );
  await waitFor(() => expect(signals).toHaveLength(2));
  expect(signals[0]?.aborted).toBe(true);
  await act(async () => {
    gates[0].resolve();
    await gates[0].promise;
  });
  expect(document.querySelector("img")).toBeNull();
  view.unmount();
  expect(signals[1]?.aborted).toBe(true);
  await act(async () => {
    gates[1].resolve();
    await gates[1].promise;
  });
});

it("keeps initials after rejected registration and never registers public artwork", async () => {
  const fetcher = vi.fn(async () =>
    Response.json({ error: "Denied" }, { status: 403 }),
  );
  vi.stubGlobal("fetch", fetcher);
  const view = render(preview("card"));
  await act(async () => {
    await fetcher.mock.results[0]?.value;
  });
  expect(document.querySelector("img")).toBeNull();
  expect(screen.getByRole("img", { name: "Agent" })).toHaveTextContent("A");
  view.rerender(preview("card", "https://images.example/public.png"));
  expect(document.querySelector("img")).toHaveAttribute(
    "src",
    "https://images.example/public.png",
  );
  expect(fetcher).toHaveBeenCalledTimes(1);
});

describe("an animated avatar", () => {
  const animation = `${community}/media/${"b".repeat(64)}.png`;
  const descriptor = `${picture}#buzz-anim=${encodeURIComponent(animation)}`;
  const fixture = (name: string) =>
    readFileSync(
      new FileURL(
        `../../../tests/fixtures/attachment-media/${name}`,
        import.meta.url,
      ),
    );
  const full = (url: string) =>
    `/api/relay/${encodeURIComponent(community)}/media?url=${encodeURIComponent(url)}`;
  /** The relay serves every animation as a fitting APNG. */
  const serve = async (url: string) =>
    url.includes("/media?")
      ? new Response(fixture("animated.png"))
      : Response.json({});
  /** Plays' own copies of the checked bytes, by object URL. */
  let opened: string[] = [];
  let revoked: string[] = [];
  let generation = 0;
  /** Preloads let go of, by clearing their source. */
  let released = 0;
  /** Images the hook decodes before a play shows, each decoding as `decode`
   * says. */
  function preloads(decode: () => Promise<void>) {
    const sources: string[] = [];
    released = 0;
    opened = [];
    revoked = [];
    generation++;
    vi.stubGlobal(
      "Image",
      class {
        set src(value: string) {
          sources.push(value);
        }
        decode = decode;
        removeAttribute(name: string) {
          if (name === "src") released++;
        }
      },
    );
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      // Named per test: plays left over from an earlier one may still end.
      const url = `blob:${generation}-play-${opened.length + 1}`;
      opened.push(url);
      return url;
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
      revoked.push(url);
    });
    vi.stubGlobal("fetch", serve);
    return sources;
  }
  // Checked animations are remembered, so a test that downloads one names its
  // own.
  let named = 0;
  const fresh = () => {
    const url = `${community}/media/${(++named).toString(16).padStart(64, "0")}.png`;
    return {
      url,
      descriptor: `${picture}#buzz-anim=${encodeURIComponent(url)}`,
    };
  };
  /** A hook that plays as soon as it can. */
  const playing = (value: string) =>
    renderHook(
      ({ play }) => useAvatarAnimation(value, community, undefined, play),
      { initialProps: { play: newAvatarPlay() } },
    );
  /** Downloads of the full-size animation. */
  const downloads = (fetcher: { mock: { calls: unknown[][] } }, url: string) =>
    fetcher.mock.calls.filter(([request]) => request === full(url)).length;

  it("plays its own decoded copy of the full-size animation, keeping the still until then", async () => {
    const decoded = deferred();
    const sources = preloads(() => decoded.promise);
    const fetcher = vi.fn(serve);
    vi.stubGlobal("fetch", fetcher);
    const { result } = playing(descriptor);
    await waitFor(() => expect(sources).toEqual([opened[0]]));
    // The relay's thumbnail is only the first frame.
    expect(downloads(fetcher, animation)).toBe(1);
    expect(result.current).toBeUndefined();
    await act(async () => {
      decoded.resolve();
      await decoded.promise;
    });
    expect(result.current).toEqual({ src: opened[0], ending: false });
  });

  it("plays once, then fades back to the still", async () => {
    preloads(() => Promise.resolve());
    const { url, descriptor } = fresh();
    const playback = await avatarAnimationPlayback(
      full(url),
      undefined,
      new AbortController().signal,
    );
    const playMs = playback?.playMs ?? 0;
    expect(playMs).toBeGreaterThan(0);
    vi.useFakeTimers();
    try {
      const { result } = playing(descriptor);
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(result.current).toEqual({ src: opened[0], ending: false });
      await act(() => vi.advanceTimersByTimeAsync(playMs - 1));
      expect(result.current?.ending).toBe(false);
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(result.current).toEqual({ src: opened[0], ending: true });
      expect(revoked.filter((url) => opened.includes(url))).toEqual([]);
      await act(() => vi.advanceTimersByTimeAsync(220));
      expect(result.current).toBeUndefined();
      expect(revoked.filter((url) => opened.includes(url))).toEqual([
        opened[0],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps no bytes once no avatar shows the animation: the next one reads it again", async () => {
    preloads(() => Promise.resolve());
    const { url, descriptor } = fresh();
    const fetcher = vi.fn(serve);
    vi.stubGlobal("fetch", fetcher);
    const first = playing(descriptor);
    await waitFor(() => expect(first.result.current?.ending).toBe(false));
    first.unmount();
    const next = playing(descriptor);
    await waitFor(() => expect(next.result.current?.ending).toBe(false));
    expect(downloads(fetcher, url)).toBe(2);
  });

  it("never shows the old picture's play over a new picture", async () => {
    const decodes = [Promise.resolve(), new Promise<void>(() => {})];
    preloads(() => decodes.shift() ?? Promise.resolve());
    const first = fresh();
    const second = fresh();
    const play = newAvatarPlay();
    const { result, rerender } = renderHook(
      ({ value }) => useAvatarAnimation(value, community, undefined, play),
      { initialProps: { value: first.descriptor } },
    );
    await waitFor(() =>
      expect(result.current).toEqual({ src: opened[0], ending: false }),
    );
    const shown: unknown[] = [];
    rerender({ value: second.descriptor });
    shown.push(result.current);
    // The new picture's file arrives while the old play would still fade.
    await waitFor(() => expect(opened).toHaveLength(2));
    shown.push(result.current);
    await new Promise((done) => setTimeout(done, 300));
    shown.push(result.current);
    expect(shown).toEqual([undefined, undefined, undefined]);
  });

  it("downloads nothing until asked to play, then plays each time from frame one and fades back when stopped", async () => {
    preloads(() => Promise.resolve());
    const fetcher = vi.fn(serve);
    vi.stubGlobal("fetch", fetcher);
    const { url, descriptor } = fresh();
    const { result, rerender } = renderHook(
      ({ play }: { play: AvatarPlayRequest | undefined }) =>
        useAvatarAnimation(descriptor, community, undefined, play),
      { initialProps: { play: undefined as AvatarPlayRequest | undefined } },
    );
    await act(async () => {});
    expect(downloads(fetcher, url)).toBe(0);
    rerender({ play: newAvatarPlay() });
    await waitFor(() =>
      expect(result.current).toEqual({ src: opened[0], ending: false }),
    );
    // Leaving early fades back at once.
    rerender({ play: undefined });
    expect(result.current).toEqual({ src: opened[0], ending: true });
    // The next play opens its own copy of the bytes already checked.
    rerender({ play: newAvatarPlay() });
    await waitFor(() =>
      expect(result.current).toEqual({ src: opened[1], ending: false }),
    );
    expect(downloads(fetcher, url)).toBe(1);
  });

  it("cancels a download when its play is stopped before the file arrives, and starts it again on the next play", async () => {
    preloads(() => Promise.resolve());
    const { url, descriptor } = fresh();
    const requests: AbortSignal[] = [];
    vi.stubGlobal("fetch", (request: string, init?: RequestInit) => {
      if (request !== full(url)) return Promise.resolve(Response.json({}));
      const signal = init?.signal as AbortSignal;
      requests.push(signal);
      return new Promise<Response>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      });
    });
    const { result, rerender } = renderHook(
      ({ play }: { play: AvatarPlayRequest | undefined }) =>
        useAvatarAnimation(descriptor, community, undefined, play),
      {
        initialProps: {
          play: newAvatarPlay() as AvatarPlayRequest | undefined,
        },
      },
    );
    await waitFor(() => expect(requests).toHaveLength(1));
    // Passing over a card on the way to another leaves nothing downloading.
    rerender({ play: undefined });
    expect(requests[0]?.aborted).toBe(true);
    await act(() => new Promise((settled) => setTimeout(settled, 20)));
    expect(requests).toHaveLength(1);
    rerender({ play: newAvatarPlay() });
    await waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1]?.aborted).toBe(false);
    expect(result.current).toBeUndefined();
  });

  it("plays a GIF saved before descriptors, but keeps animations over the playback budget still", async () => {
    const small = `${community}/media/${"c".repeat(64)}.gif`;
    const large = `${community}/media/${"d".repeat(64)}.gif`;
    const wide = `${community}/media/${"e".repeat(64)}.webp`;
    const elsewhere = `https://other.example/media/${"f".repeat(64)}.gif`;
    const webp = fixture("animated.webp");
    const canvas = webpChunks(webp).find(({ kind }) => kind === "VP8X");
    canvas?.payload.set([0, 2, 0], 4); // 513 pixels wide.
    let largeCancelled = false;
    let wideRead = false;
    const requests: { url: string; range: string | null }[] = [];
    const sources = preloads(() => Promise.resolve());
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      requests.push({ url, range: new Headers(init?.headers).get("range") });
      if (url === full(small)) return new Response(fixture("animated.gif"));
      if (url === full(large))
        // No length up front, so only the byte cap stops it.
        return new Response(
          new ReadableStream({
            start: (stream) => stream.enqueue(fixture("animated.gif")),
            pull: (stream) => stream.enqueue(new Uint8Array(1024 * 1024)),
            cancel: () => {
              largeCancelled = true;
            },
          }),
        );
      if (url === full(wide))
        return new Response(
          new ReadableStream({
            start: (stream) => stream.enqueue(webp),
            pull: (stream) => {
              wideRead = true;
              stream.close();
            },
          }),
        );
      return Response.json({});
    });
    // An uploaded descriptor meets the same check.
    const described = `${picture}#buzz-anim=${encodeURIComponent(wide)}`;
    const views = [small, large, wide, elsewhere, described].map(playing);
    await waitFor(() => expect(views[0]?.result.current?.src).toBe(sources[0]));
    await waitFor(() => expect(largeCancelled && wideRead).toBe(true));
    await act(() => new Promise((settled) => setTimeout(settled, 0)));
    expect(views.slice(1).map((view) => view.result.current)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(sources).toHaveLength(1);
    // Never more than the budget is asked for, and never from another host.
    // The descriptor names no type, so it reads its own copy of the budget.
    expect(requests.filter(({ url }) => url.includes("media"))).toEqual([
      ...[small, large, wide].map((saved) => ({
        url: full(saved),
        range: "bytes=0-29",
      })),
      { url: full(wide), range: `bytes=0-${ANIMATION_MAX}` },
    ]);
  });

  it("cancels a saved animation's download once no avatar shows it", async () => {
    const saved = `${community}/media/${"2".repeat(64)}.gif`;
    let download: AbortSignal | undefined;
    preloads(() => Promise.resolve());
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      if (url !== full(saved)) return Promise.resolve(Response.json({}));
      download = init?.signal ?? undefined;
      return new Promise<Response>((_, reject) => {
        download?.addEventListener("abort", () => reject(download?.reason), {
          once: true,
        });
      });
    });
    const { unmount } = playing(saved);
    await waitFor(() => expect(download).toBeDefined());
    unmount();
    expect(download?.aborted).toBe(true);
  });

  it("lets a healthy avatar play after two stalled downloads, and retries on recovery", async () => {
    vi.useFakeTimers();
    try {
      const first = `${community}/media/${"5".repeat(64)}.gif`;
      const second = `${community}/media/${"6".repeat(64)}.gif`;
      const healthy = `${community}/media/${"7".repeat(64)}.gif`;
      const signals: AbortSignal[] = [];
      let recovered = false;
      preloads(() => Promise.resolve());
      vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
        if (!url.includes("/media?")) return Promise.resolve(Response.json({}));
        if (url === full(healthy) || (url === full(first) && recovered))
          return Promise.resolve(new Response(fixture("animated.gif")));
        const signal = init?.signal;
        if (!signal) throw new Error("Expected an abortable avatar download");
        signals.push(signal);
        if (url === full(second)) {
          // The response can stall after headers, too.
          return Promise.resolve(
            new Response(
              new ReadableStream({
                start(stream) {
                  signal.addEventListener(
                    "abort",
                    () => stream.error(signal.reason),
                    {
                      once: true,
                    },
                  );
                },
              }),
            ),
          );
        }
        return new Promise<Response>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        });
      });
      const views = [first, second, healthy].map(playing);
      await act(async () => {});
      expect(signals).toHaveLength(2);
      expect(views[2]?.result.current).toBeUndefined();

      recovered = true;
      act(() => retryFailedImages());
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(signals.every((signal) => signal.aborted)).toBe(true);
      expect(views[2]?.result.current?.ending).toBe(false);
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(views[0]?.result.current?.ending).toBe(false);
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it("plays an avatar whose slow download keeps making progress", async () => {
    vi.useFakeTimers();
    try {
      const saved = `${community}/media/${"8".repeat(64)}.gif`;
      const gif = fixture("animated.gif");
      preloads(() => Promise.resolve());
      vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
        if (url !== full(saved)) return Response.json({});
        const signal = init?.signal;
        return new Response(
          new ReadableStream({
            start(stream) {
              const first = setTimeout(
                () => stream.enqueue(gif.subarray(0, 100)),
                6_000,
              );
              const last = setTimeout(() => {
                stream.enqueue(gif.subarray(100));
                stream.close();
              }, 12_000);
              signal?.addEventListener(
                "abort",
                () => {
                  clearTimeout(first);
                  clearTimeout(last);
                  stream.error(signal.reason);
                },
                { once: true },
              );
            },
          }),
        );
      });
      const { result } = playing(saved);
      await act(async () => {});
      await act(() => vi.advanceTimersByTimeAsync(6_000));
      expect(result.current).toBeUndefined();
      await act(() => vi.advanceTimersByTimeAsync(6_000));
      expect(result.current?.ending).toBe(false);
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  /** The system's reduced-motion setting, changeable while mounted. */
  function motionSetting(reduced: boolean) {
    const listeners = new Set<() => void>();
    vi.stubGlobal("matchMedia", () => ({
      get matches() {
        return reduced;
      },
      addEventListener: (_: string, listener: () => void) =>
        listeners.add(listener),
      removeEventListener: (_: string, listener: () => void) =>
        listeners.delete(listener),
    }));
    return (next: boolean) =>
      act(() => {
        reduced = next;
        for (const listener of listeners) listener();
      });
  }

  it("with Animate avatars off, fetches nothing, and turning it off mid-play returns to the still", async () => {
    preloads(() => Promise.resolve());
    const fetcher = vi.fn(serve);
    vi.stubGlobal("fetch", fetcher);
    const { url, descriptor } = fresh();
    animateAvatarsPreference.set(false);
    try {
      const off = playing(descriptor);
      await act(() => new Promise((settled) => setTimeout(settled, 20)));
      expect(downloads(fetcher, url)).toBe(0);
      expect(off.result.current).toBeUndefined();
      off.unmount();
      animateAvatarsPreference.set(true);
      const on = playing(descriptor);
      await waitFor(() =>
        expect(on.result.current).toEqual({ src: opened[0], ending: false }),
      );
      act(() => {
        animateAvatarsPreference.set(false);
      });
      // Straight to the still, and the play's copy is let go of.
      expect(on.result.current).toBeUndefined();
      await waitFor(() => expect(revoked).toContain(opened[0]));
      // Turning it back on isn't an opening; only the next play reads it.
      const before = downloads(fetcher, url);
      act(() => {
        animateAvatarsPreference.set(true);
      });
      await act(() => new Promise((settled) => setTimeout(settled, 20)));
      expect(on.result.current).toBeUndefined();
      expect(opened).toHaveLength(1);
      expect(downloads(fetcher, url)).toBe(before);
      on.rerender({ play: newAvatarPlay() });
      await waitFor(() => expect(on.result.current?.src).toBe(opened[1]));
    } finally {
      animateAvatarsPreference.set(true);
    }
  });

  it("never fetches the animation under reduced motion, and follows the setting live", async () => {
    const setReduced = motionSetting(true);
    const sources = preloads(() => Promise.resolve());
    const fetcher = vi.fn(serve);
    vi.stubGlobal("fetch", fetcher);
    const saved = `${community}/media/${"3".repeat(64)}.gif`;
    playing(saved);
    const { result, rerender } = playing(descriptor);
    await act(async () => {});
    expect(sources).toEqual([]);
    expect(fetcher).not.toHaveBeenCalledWith(full(saved), expect.anything());
    setReduced(false);
    rerender({ play: newAvatarPlay() });
    await waitFor(() => expect(result.current?.src).toBe(sources[0]));
    setReduced(true);
    expect(result.current).toBeUndefined();
  });

  /** Downloads of the descriptor's animation, each answered by the test. */
  function answeredDownloads(animation: string) {
    const attempts: {
      resolve: () => void;
      reject: (reason: Error) => void;
    }[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      if (url !== full(animation)) return Promise.resolve(Response.json({}));
      return new Promise<Response>((resolve, reject) => {
        attempts.push({
          resolve: () => resolve(new Response(fixture("animated.png"))),
          reject,
        });
      });
    });
    return attempts;
  }

  it("never starts a second request while one is pending, and retries at once if a recovery came during it", async () => {
    preloads(() => Promise.resolve());
    const { url, descriptor } = fresh();
    const attempts = answeredDownloads(url);
    const { result } = playing(descriptor);
    await waitFor(() => expect(attempts).toHaveLength(1));
    act(() => retryFailedImages());
    expect(attempts).toHaveLength(1);
    await act(async () => attempts[0]?.reject(new Error("Unavailable")));
    await waitFor(() => expect(attempts).toHaveLength(2));
    await act(async () => attempts[1]?.resolve());
    await waitFor(() => expect(result.current?.ending).toBe(false));
  });

  it("plays in a waiting mount as soon as another mount of the same animation loads it", async () => {
    preloads(() => Promise.resolve());
    const { url, descriptor } = fresh();
    const attempts = answeredDownloads(url);
    const card = playing(descriptor);
    await waitFor(() => expect(attempts).toHaveLength(1));
    await act(async () => attempts[0]?.reject(new Error("Unavailable")));
    expect(card.result.current).toBeUndefined();
    // Long before the card's own 2 s retry.
    const details = playing(descriptor);
    await waitFor(() => expect(attempts).toHaveLength(2));
    await act(async () => attempts[1]?.resolve());
    await waitFor(() => expect(details.result.current?.ending).toBe(false));
    await waitFor(() => expect(card.result.current?.ending).toBe(false));
    // The card took the bytes the details loaded, without its own download.
    expect(attempts).toHaveLength(2);
  });

  it("makes no request after unmounting, even with a retry scheduled", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      preloads(() => Promise.resolve());
      const { url, descriptor } = fresh();
      const attempts = answeredDownloads(url);
      const { unmount } = playing(descriptor);
      await waitFor(() => expect(attempts).toHaveLength(1));
      await act(async () => attempts[0]?.reject(new Error("Unavailable")));
      unmount();
      act(() => retryFailedImages());
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(attempts).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets go of a play still decoding once no avatar shows it", async () => {
    const sources = preloads(() => new Promise(() => {}));
    const { unmount } = playing(descriptor);
    await waitFor(() => expect(sources).toHaveLength(1));
    expect(released).toBe(0);
    unmount();
    expect(released).toBe(1);
    expect(revoked.filter((url) => opened.includes(url))).toEqual([opened[0]]);
  });

  it("keeps the still after a failed download and retries on the mounted-image schedule", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      preloads(() => Promise.resolve());
      const { url, descriptor } = fresh();
      const attempts = answeredDownloads(url);
      const { result } = playing(descriptor);
      await waitFor(() => expect(attempts).toHaveLength(1));
      await act(async () => attempts[0]?.reject(new Error("Unavailable")));
      expect(result.current).toBeUndefined();
      await act(() => vi.advanceTimersByTimeAsync(2_000));
      expect(attempts).toHaveLength(2);
      await act(async () => attempts[1]?.resolve());
      await waitFor(() => expect(result.current?.ending).toBe(false));
    } finally {
      vi.useRealTimers();
    }
  });

  it("ends a play whose retries run out, so the next one downloads again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      preloads(() => Promise.resolve());
      const { url, descriptor } = fresh();
      const attempts = answeredDownloads(url);
      const { result: portrait } = renderHook(() => {
        const [play, point] = usePlayWhilePointedAt({}, "opening");
        return {
          point,
          shown: useAvatarAnimation(descriptor, community, undefined, play),
        };
      });
      const hover = () =>
        act(() =>
          portrait.current.point.onPointerEnter({
            pointerType: "mouse",
          } as never),
        );
      for (const [index, delay] of [0, 2_000, 10_000, 30_000].entries()) {
        await act(() => vi.advanceTimersByTimeAsync(delay));
        await waitFor(() => expect(attempts).toHaveLength(index + 1));
        await act(async () => attempts[index]?.reject(new Error("Offline")));
      }
      hover();
      await waitFor(() => expect(attempts).toHaveLength(5));
      await act(async () => attempts[4]?.resolve());
      await waitFor(() => expect(portrait.current.shown?.ending).toBe(false));
    } finally {
      vi.useRealTimers();
    }
  });
});
