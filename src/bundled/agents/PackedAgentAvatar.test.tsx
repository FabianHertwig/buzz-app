// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { agentAvatars } from "../../features/agents/avatar-packs";
import { animateAvatarsPreference } from "../../features/profiles/animate-avatars-preference";
import {
  newAvatarPlay,
  type AvatarPlayRequest,
} from "../../features/profiles/avatar-play";
import { PackedAgentAvatar, PackedAvatarsTogether } from "./PackedAgentAvatar";
const motion = new EventTarget() as EventTarget & { matches: boolean };
const [avatar, next] = agentAvatars;
if (!avatar || !next) throw new Error("Missing fixture avatars");
let started: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.useFakeTimers();
  motion.matches = false;
  vi.stubGlobal("matchMedia", (query: string) => {
    expect(query).toBe("(prefers-reduced-motion: reduce)");
    return motion;
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  started = vi
    .spyOn(HTMLMediaElement.prototype, "play")
    .mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  act(() => animateAvatarsPreference.set(true));
  localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const videos = () => [...document.querySelectorAll("video")];
const still = (label = avatar.label) =>
  screen.getByRole("img", { name: label });
/** The latest video shows its first frame, `seconds` long. */
function showFrame(seconds = 10) {
  const video = videos().at(-1);
  if (!video) throw new Error("Missing avatar video");
  Object.defineProperty(video, "duration", { value: seconds });
  fireEvent.playing(video);
  return video;
}
const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));

it.each([
  ["MacIntel", "AppleWebKit Safari", "hevc"],
  ["iPhone", "AppleWebKit Safari", "hevc"],
  ["MacIntel", "AppleWebKit Chrome", "webm"],
  ["Linux x86_64", "AppleWebKit Safari", "webm"],
  ["Win32", "AppleWebKit Chrome", "webm"],
] as const)(
  "prefers the codec whose transparency plays on %s / %s, and keeps the still when the last one fails",
  (platform, userAgent, codec) => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(userAgent);
    render(<PackedAgentAvatar avatar={avatar} play={newAvatarPlay()} />);
    const sources = [...document.querySelectorAll("source")];
    const other = codec === "hevc" ? "webm" : "hevc";
    expect(sources.map((source) => source.src)).toEqual([
      avatar.animations[codec].url,
      avatar.animations[other].url,
    ]);
    fireEvent.error(sources[1] as HTMLElement);
    expect(videos()).toHaveLength(0);
    expect(still()).toHaveAttribute("src", avatar.preview);
  },
);

it.each([
  ["cuts a long loop at 5 s", 20, 5_000],
  ["runs whole short loops for about 2.5 s", 1.2, 2_400],
  ["plays a loop of unknown length for 5 s", Number.NaN, 5_000],
  ["plays a loop that reports no length for 5 s", 0, 5_000],
])("plays once, then fades to its still: %s", (_, seconds, playMs) => {
  render(<PackedAgentAvatar avatar={avatar} play={newAvatarPlay()} />);
  // The still stays until there is a frame to show.
  wait(1_000);
  expect(still()).not.toHaveAttribute("data-under-play");
  const video = showFrame(seconds);
  expect(video.muted && video.defaultMuted && !video.controls).toBe(true);
  expect(still()).toHaveAttribute("data-under-play", "playing");
  wait(playMs - 1);
  expect(video).toHaveAttribute("data-phase", "playing");
  wait(1);
  expect(video).toHaveAttribute("data-phase", "ending");
  expect(still()).toHaveAttribute("data-under-play", "ending");
  wait(220);
  expect(videos()).toHaveLength(0);
  expect(still()).not.toHaveAttribute("data-under-play");
  wait(60_000);
  expect(started).toHaveBeenCalledOnce();
});

it("downloads nothing until asked, plays again for each new play, and fades early when it is cleared", () => {
  const view = render(<PackedAgentAvatar avatar={avatar} />);
  expect(videos()).toHaveLength(0);
  view.rerender(<PackedAgentAvatar avatar={avatar} play={newAvatarPlay()} />);
  const first = showFrame();
  view.rerender(<PackedAgentAvatar avatar={avatar} />);
  expect(first).toHaveAttribute("data-phase", "ending");
  view.rerender(<PackedAgentAvatar avatar={avatar} play={newAvatarPlay()} />);
  wait(220);
  expect(videos()).not.toContain(first);
  expect(videos()).toHaveLength(1);
  // Cleared before its first frame, it is dropped without a fade.
  view.rerender(<PackedAgentAvatar avatar={avatar} />);
  expect(videos()).toHaveLength(0);
});

/** A portrait and its backdrop, which play together. */
const pair = (play?: AvatarPlayRequest) => (
  <PackedAvatarsTogether>
    <PackedAgentAvatar avatar={avatar} fit="cover" play={play} />
    <PackedAgentAvatar avatar={avatar} play={play} />
  </PackedAvatarsTogether>
);
const phases = () => videos().map((video) => video.dataset.phase);

it("starts and fades a portrait and its backdrop together, once both have a frame", () => {
  const view = render(pair(newAvatarPlay()));
  const [backdrop] = videos();
  if (!backdrop) throw new Error("Missing backdrop video");
  Object.defineProperty(backdrop, "duration", { value: 10 });
  fireEvent.playing(backdrop);
  // Held on its first frame while the portrait still loads.
  expect(backdrop.pause).toHaveBeenCalled();
  wait(1_400);
  expect(phases()).toEqual(["loading", "loading"]);
  showFrame();
  expect(phases()).toEqual(["playing", "playing"]);
  // Only the held one needed starting again.
  expect(started).toHaveBeenCalledTimes(3);
  expect(started.mock.contexts[2]).toBe(backdrop);
  // One timer, from when both started.
  wait(4_999);
  expect(phases()).toEqual(["playing", "playing"]);
  wait(1);
  expect(phases()).toEqual(["ending", "ending"]);
  // A replay during the fade is a play of its own.
  view.rerender(pair(newAvatarPlay()));
  expect(phases()).toEqual(["ending", "loading", "ending", "loading"]);
  wait(220);
  expect(phases()).toEqual(["loading", "loading"]);
});

it("plays a portrait and its backdrop when Strict Mode mounts them twice", () => {
  render(<StrictMode>{pair(newAvatarPlay())}</StrictMode>);
  expect(phases()).toEqual(["loading", "loading"]);
  for (const video of videos()) fireEvent.playing(video);
  expect(phases()).toEqual(["playing", "playing"]);
});

it("still plays when holding the first copy aborts its request to play", async () => {
  started.mockRejectedValueOnce(new DOMException("Paused", "AbortError"));
  render(pair(newAvatarPlay()));
  await act(async () => {});
  expect(phases()).toEqual(["loading", "loading"]);
});

it.each([0, 1])(
  "keeps a portrait and its backdrop still when copy %i can't play",
  (broken) => {
    render(pair(newAvatarPlay()));
    const all = videos();
    const [bad, good] = broken ? [all[1], all[0]] : [all[0], all[1]];
    fireEvent.playing(good as HTMLElement);
    fireEvent.error(bad as HTMLElement);
    expect(videos()).toHaveLength(0);
    expect(document.querySelector("[data-under-play]")).toBeNull();
  },
);

it("never shows a play over the next picture", () => {
  const view = render(
    <PackedAgentAvatar avatar={avatar} play={newAvatarPlay()} />,
  );
  const first = showFrame();
  view.rerender(<PackedAgentAvatar avatar={next} play={newAvatarPlay()} />);
  expect(videos()).not.toContain(first);
  expect(still(next.label)).not.toHaveAttribute("data-under-play");
  expect(videos()).toHaveLength(1);
});

it.each([
  [
    "Reduce Motion",
    (on: boolean) => {
      motion.matches = on;
      motion.dispatchEvent(new Event("change"));
    },
  ],
  ["Animate avatars off", (on: boolean) => animateAvatarsPreference.set(!on)],
])(
  "%s stops a play at once, and nothing downloads while it lasts",
  (_, setStill) => {
    const view = render(
      <PackedAgentAvatar avatar={avatar} play={newAvatarPlay()} />,
    );
    showFrame();
    act(() => setStill(true));
    expect(videos()).toHaveLength(0);
    expect(still()).not.toHaveAttribute("data-under-play");
    view.rerender(<PackedAgentAvatar avatar={avatar} play={newAvatarPlay()} />);
    expect(videos()).toHaveLength(0);
    // Allowing it again isn't an opening; only the next play downloads.
    act(() => setStill(false));
    expect(videos()).toHaveLength(0);
    view.rerender(<PackedAgentAvatar avatar={avatar} play={newAvatarPlay()} />);
    expect(videos()).toHaveLength(1);
  },
);

it("keeps the still when autoplay is blocked, and tries again on the next play", async () => {
  started.mockRejectedValueOnce(new DOMException("Blocked", "NotAllowedError"));
  const view = render(
    <PackedAgentAvatar avatar={avatar} play={newAvatarPlay()} />,
  );
  await act(async () => {});
  expect(videos()).toHaveLength(0);
  view.rerender(<PackedAgentAvatar avatar={avatar} play={newAvatarPlay()} />);
  showFrame();
  expect(still()).toHaveAttribute("data-under-play", "playing");
});
