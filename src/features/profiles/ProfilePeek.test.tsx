// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { setClockPreference } from "../../shared/clock-preference";
import { stubAvatarBrowserApis } from "../agents/avatar-testing";
stubAvatarBrowserApis();
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { agentAvatars } from "../agents/avatar-packs";
import { createAgentChoices } from "../agents/choices";
import { createAgentLibrary } from "../agents/library";
import { localAgentsFixture } from "../agents/local-testing";
import { createRelaySession, type RelaySession } from "../relay/session";
import { mediaUrl } from "../relay/transport";
import { PREVIEW_REST_MS } from "../../shared/design-system/ui/hoverIntent";
import { newMessageLink } from "../direct-messages/message-person";
import { readFileSync } from "node:fs";
import { stubAnimationPlays } from "./avatar-animation-testing";
import { ProfilePeek } from "./ProfilePeek";

beforeEach(() => {
  vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(
    1024,
  );
  vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(
    768,
  );
  // jsdom has no native top layer. Rendered placement is checked in the browser.
  HTMLElement.prototype.showPopover = function () {
    this.style.display = "block";
  };
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(HTMLElement.prototype, "showPopover");
});
const person = "a".repeat(64);
const viewer = "b".repeat(64);
const community = "https://community.test";
const still = `${community}/media/${"1".repeat(64)}.png`;
const loop = `${community}/media/${"2".repeat(64)}.gif`;
const animated = `${still}#buzz-anim=${encodeURIComponent(loop)}`;
/** Signs a read the way the session's real media access does: only the
 * community's own media, never another origin's. */
const proxied = (url: string) => `/relay-media?url=${encodeURIComponent(url)}`;
const media = (url: string) => mediaUrl(url, proxied, community);
/** A preview opened from an avatar, with downloads of the uploaded animation
 * counted. */
function animatedPeek({
  avatarSource = animated,
  agent = true,
  session = true,
}: {
  avatarSource?: string;
  agent?: boolean;
  session?: boolean;
} = {}) {
  const owner = createRelaySession(null);
  const gif = readFileSync("tests/fixtures/attachment-media/animated.gif");
  const fetcher = vi.fn(async (url: string) =>
    url === proxied(loop) ? new Response(gif.slice()) : Response.json({}),
  );
  vi.stubGlobal("fetch", fetcher);
  // jsdom decodes nothing; the fixture decodes in real browsers.
  HTMLImageElement.prototype.decode = () => Promise.resolve();
  vi.stubGlobal(
    "Image",
    class {
      src = "";
      decode = () => Promise.resolve();
      removeAttribute() {}
    },
  );
  const plays = stubAnimationPlays();
  const view = render(
    <ProfilePeek
      trigger={
        <button type="button" aria-label="Avatar">
          Agent
        </button>
      }
      name="Agent"
      picture="still"
      avatarSource={avatarSource}
      pubkey={person}
      agent={agent}
      session={session ? { ...owner.session, media } : undefined}
      viewer={viewer}
      channelId="channel"
      target="profile"
      onOpen={() => true}
    />,
  );
  const trigger = screen.getByRole("button", { name: "Avatar" });
  vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(
    new DOMRect(100, 100, 40, 40),
  );
  return {
    trigger,
    plays,
    downloads: () => fetcher.mock.calls.filter(([url]) => url !== "").length,
    loops: () =>
      fetcher.mock.calls.filter(([url]) => url === proxied(loop)).length,
    dispose() {
      view.unmount();
      owner.dispose();
      Reflect.deleteProperty(HTMLImageElement.prototype, "decode");
    },
  };
}
/** The portrait's and the backdrop's play layers. */
const portraitPlay = () => document.querySelector("img[data-avatar-animation]");
const backdropPlay = (src: string) =>
  [...document.querySelectorAll<HTMLElement>("[style]")].find((element) =>
    element.style.backgroundImage.includes(src),
  );

it("plays an agent's uploaded animation once in its preview each time it opens, while the avatar stays still", async () => {
  const peek = animatedPeek();
  try {
    // Nothing downloads for the avatar itself.
    await act(() => new Promise((settled) => setTimeout(settled, 20)));
    expect(peek.loops()).toBe(0);
    const user = userEvent.setup();
    await user.tab();
    await screen.findByRole("dialog", { name: "Agent profile preview" });
    await waitFor(() =>
      expect(portraitPlay()).toHaveProperty("src", peek.plays[0]),
    );
    // The backdrop plays the same copy.
    expect(backdropPlay(peek.plays[0] ?? "")).toBeDefined();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // Reopening plays its own copy again, from the start, read again through
    // the community's media access: a closed preview keeps no bytes.
    peek.trigger.blur();
    await user.tab();
    await screen.findByRole("dialog", { name: "Agent profile preview" });
    await waitFor(() =>
      expect(portraitPlay()).toHaveProperty("src", peek.plays[1]),
    );
    expect(backdropPlay(peek.plays[1] ?? "")).toBeDefined();
    expect(peek.loops()).toBe(2);
    // Pointing at the portrait meanwhile, then leaving, changes nothing.
    const portrait = portraitPlay()?.closest(".buzz-avatar");
    if (!portrait) throw new Error("Missing portrait");
    fireEvent.pointerOver(portrait);
    fireEvent.pointerOut(portrait, { relatedTarget: document.body });
    expect(peek.plays).toHaveLength(2);
    expect(portraitPlay()).not.toHaveAttribute("data-ending");
    await waitFor(() => expect(portraitPlay()).toBeNull(), { timeout: 6_000 });
    // After that, it plays the file the preview already has once more.
    fireEvent.pointerOver(portrait);
    await waitFor(() =>
      expect(
        document.querySelector(`img[src="${peek.plays[2]}"]`),
      ).toBeTruthy(),
    );
    expect(peek.loops()).toBe(2);
  } finally {
    peek.dispose();
  }
});

it("plays an agent's built-in avatar once when its preview opens, and again when pointed at", async () => {
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  const peek = animatedPeek({ avatarSource: agentAvatars[0]?.url ?? "" });
  const videos = () => document.querySelectorAll("video");
  try {
    expect(videos()).toHaveLength(0);
    await userEvent.setup().tab();
    await screen.findByRole("dialog", { name: "Agent profile preview" });
    // One behind the portrait and one in it; none beside the message.
    expect(videos()).toHaveLength(2);
    expect(peek.trigger.querySelector("video")).toBeNull();
    const portrait = document.querySelector(".buzz-avatar");
    if (!portrait) throw new Error("Missing portrait");
    // Neither could play, so only a new play brings one back.
    for (const video of videos()) fireEvent.error(video);
    expect(videos()).toHaveLength(0);
    fireEvent.pointerOver(portrait);
    expect(videos()).toHaveLength(2);
    expect(play).toHaveBeenCalledTimes(4);
    // They start together, once both have a frame.
    const phases = () => [...videos()].map((video) => video.dataset.phase);
    const [backdrop, front] = videos();
    if (!backdrop || !front) throw new Error("Missing replay");
    fireEvent.playing(backdrop);
    expect(phases()).toEqual(["loading", "loading"]);
    fireEvent.playing(front);
    expect(phases()).toEqual(["playing", "playing"]);
  } finally {
    peek.dispose();
  }
});

it.each([
  [
    "a person's preview of a built-in avatar",
    { agent: false, avatarSource: agentAvatars[0]?.url ?? "" },
  ],
  ["a person's preview", { agent: false }],
  ["a preview without a session", { session: false }],
  [
    "an animation hosted elsewhere",
    {
      avatarSource: animated.replaceAll("community.test", "elsewhere.test"),
    },
  ],
  [
    "a GIF picture hosted elsewhere",
    { avatarSource: loop.replace("community.test", "elsewhere.test") },
  ],
])("downloads nothing and stays still in %s", async (_, options) => {
  const peek = animatedPeek(options);
  try {
    await userEvent.setup().tab();
    await screen.findByRole("dialog", { name: /profile preview/ });
    await act(() => new Promise((settled) => setTimeout(settled, 20)));
    expect(peek.downloads()).toBe(0);
    expect(portraitPlay()).toBeNull();
    expect(document.querySelector("video")).toBeNull();
    expect(peek.plays).toEqual([]);
  } finally {
    peek.dispose();
  }
});

/** Without `dm`, the viewer has no DM with the person yet. */
function fixture(
  agent = false,
  agentChoices?: RelaySession["agentChoices"],
  dm = true,
  tz?: string,
) {
  const owner = createRelaySession(null);
  const list = owner.session.channels.list();
  const open =
    vi.fn<(keys: readonly string[], signal: AbortSignal) => Promise<string>>();
  const onOpen = vi.fn(() => true);
  const profiles = new Map([
    [person, { name: "Morgan", ...(tz ? { tz } : {}) }],
  ]);
  const session = {
    ...owner.session,
    profiles: tz
      ? { ...owner.session.profiles, snapshot: () => profiles }
      : owner.session.profiles,
    agentChoices: agentChoices ?? owner.session.agentChoices,
    directMessages: { ...owner.session.directMessages, available: true, open },
    channels: {
      ...owner.session.channels,
      list: () => ({
        ...list,
        channels: dm
          ? [
              {
                id: "dm-1",
                name: "Morgan",
                channelType: "dm" as const,
                participants: [person],
              },
            ]
          : [],
      }),
    },
  };
  const view = render(
    <>
      <ProfilePeek
        trigger={<button type="button">Avatar</button>}
        name="Morgan"
        picture={undefined}
        pubkey={person}
        agent={agent}
        session={session}
        viewer={viewer}
        channelId="source"
        target="profile"
        onOpen={onOpen}
      />
      <button type="button">Next</button>
    </>,
  );
  // Supply visible anchor geometry; jsdom otherwise reports a clipped zero-size trigger.
  vi.spyOn(
    screen.getByRole("button", { name: "Avatar" }),
    "getBoundingClientRect",
  ).mockReturnValue(new DOMRect(100, 100, 40, 40));
  return { owner, open, onOpen, view };
}

it("offers Message for a hosted agent while owned community evidence is available", async () => {
  const source = localAgentsFixture();
  const lifetime = new AbortController();
  const hosted = {
    pubkey: person,
    name: "Morgan",
    owner: viewer,
    relayUrl: "https://relay.example.test",
  };
  source.set({ hosted: [hosted] });
  const choices = createAgentChoices({
    scope: `${hosted.relayUrl}:${viewer}`,
    library: createAgentLibrary(undefined).queries,
    native: source,
    signal: lifetime.signal,
  });
  const f = fixture(true, choices);
  const user = userEvent.setup();
  try {
    expect(choices.snapshot().identities).toEqual([
      {
        pubkey: person,
        name: "Morgan",
        managed: false,
        messageable: true,
        execution: "remote",
      },
    ]);
    f.open.mockResolvedValueOnce("hosted-dm");
    await user.tab();
    await screen.findByRole("dialog", { name: "Morgan profile preview" });
    expect(screen.getByRole("button", { name: "Message" })).toBeVisible();
    act(() => source.set({ hosted: [] }));
    expect(screen.queryByRole("button", { name: "Message" })).toBeNull();
    act(() => source.set({ hosted: [hosted] }));
    fireEvent.click(screen.getByRole("button", { name: "Message" }));
    expect(f.open).toHaveBeenCalledExactlyOnceWith(
      [person],
      expect.any(AbortSignal),
    );
    await waitFor(() =>
      expect(f.onOpen).toHaveBeenCalledWith("buzz://channel/hosted-dm"),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  } finally {
    f.view.unmount();
    lifetime.abort();
    f.owner.dispose();
  }
});

it("tabs through both actions, restores the avatar on Escape, and resumes after the preview", async () => {
  const f = fixture();
  const user = userEvent.setup();
  try {
    await user.tab();
    await screen.findByRole("dialog", { name: "Morgan profile preview" });
    await user.tab();
    expect(screen.getByRole("button", { name: "View profile" })).toHaveFocus();
    expect(
      screen.getByRole("button", { name: "View profile" }),
    ).toHaveAccessibleDescription(/Morgan/);
    await user.tab();
    expect(screen.getByRole("button", { name: "Message" })).toHaveFocus();
    await user.tab({ shift: true });
    expect(screen.getByRole("button", { name: "View profile" })).toHaveFocus();
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Avatar" })).toHaveFocus(),
    );
    await user.tab();
    expect(screen.getByRole("button", { name: "Next" })).toHaveFocus();
  } finally {
    f.view.unmount();
    f.owner.dispose();
  }
});

it("shows DM failure, retries, and opens the returned conversation without sending a message", async () => {
  const f = fixture();
  const user = userEvent.setup();
  let resolve!: (id: string) => void;
  const pending = new Promise<string>((done) => {
    resolve = done;
  });
  try {
    f.open.mockRejectedValueOnce(new Error("Offline"));
    await user.tab();
    await screen.findByRole("dialog");
    fireEvent.click(screen.getByRole("button", { name: "Message" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Offline");
    f.open.mockReturnValueOnce(pending);
    fireEvent.click(screen.getByRole("button", { name: "Message" }));
    expect(f.open).toHaveBeenLastCalledWith([person], expect.any(AbortSignal));
    expect(screen.getByRole("button", { name: "Message" })).toHaveAttribute(
      "aria-busy",
      "true",
    );
    fireEvent.click(screen.getByRole("button", { name: "Message" }));
    expect(f.open).toHaveBeenCalledTimes(2);
    await act(async () => resolve("dm-1"));
    expect(f.onOpen).toHaveBeenCalledWith("buzz://channel/dm-1");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  } finally {
    resolve?.("dm-1");
    f.view.unmount();
    f.owner.dispose();
  }
});

it("cancels a pending open when the preview is dismissed and ignores its late result", async () => {
  const f = fixture();
  const user = userEvent.setup();
  let resolve!: (id: string) => void;
  const pending = new Promise<string>((done) => {
    resolve = done;
  });
  try {
    f.open.mockReturnValueOnce(pending);
    await user.tab();
    await screen.findByRole("dialog");
    await user.tab();
    await user.tab();
    fireEvent.click(screen.getByRole("button", { name: "Message" }));
    const signal = f.open.mock.calls[0]?.[1];
    await user.keyboard("{Escape}");
    await waitFor(() => expect(signal?.aborted).toBe(true));
    await act(async () => resolve("dm-1"));
    expect(f.onOpen).not.toHaveBeenCalled();
  } finally {
    resolve?.("dm-1");
    f.view.unmount();
    f.owner.dispose();
  }
});

it("opens a draft to someone without a DM, creating nothing until it is sent", async () => {
  const f = fixture(false, undefined, false);
  const user = userEvent.setup();
  try {
    await user.tab();
    await screen.findByRole("dialog");
    fireEvent.click(screen.getByRole("button", { name: "Message" }));
    await waitFor(() =>
      expect(f.onOpen).toHaveBeenCalledExactlyOnceWith(newMessageLink(person)),
    );
    expect(f.open).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  } finally {
    f.view.unmount();
    f.owner.dispose();
  }
});

it("records the originating avatar as the profile navigation focus target", async () => {
  const f = fixture();
  const user = userEvent.setup();
  try {
    f.onOpen.mockImplementation(() => {
      expect(screen.getByRole("button", { name: "Avatar" })).toHaveFocus();
      return true;
    });
    await user.tab();
    await screen.findByRole("dialog");
    await user.tab();
    await user.keyboard("{Enter}");
    expect(f.onOpen).toHaveBeenCalledWith("profile");
  } finally {
    f.view.unmount();
    f.owner.dispose();
  }
});

it("opens on hover over revealed message actions only in compact density", async () => {
  vi.useFakeTimers();
  const rest = () => act(() => vi.advanceTimersByTimeAsync(PREVIEW_REST_MS));
  const f = fixture();
  const avatar = screen.getByRole("button", { name: "Avatar" });
  // The row's hover toolbar is showing, as it is while the pointer is anywhere
  // in a compact row.
  f.view.container.setAttribute("data-actions-revealed", "");
  try {
    fireEvent.mouseEnter(avatar);
    fireEvent.mouseMove(avatar, { movementX: 4 });
    await rest();
    expect(avatar).not.toHaveAttribute("data-popup-open");
    fireEvent.mouseLeave(avatar);
    act(() =>
      document.documentElement.setAttribute("data-message-density", "compact"),
    );
    fireEvent.mouseEnter(avatar);
    fireEvent.mouseMove(avatar, { movementX: 4 });
    await rest();
    expect(
      screen.getByRole("dialog", { name: "Morgan profile preview" }),
    ).toBeVisible();
  } finally {
    document.documentElement.removeAttribute("data-message-density");
    f.view.unmount();
    f.owner.dispose();
    vi.useRealTimers();
  }
});

it("suppresses hover on a newly mounted avatar until the pointer moves", async () => {
  vi.useFakeTimers();
  const rest = () => act(() => vi.advanceTimersByTimeAsync(PREVIEW_REST_MS));
  // Simulate clicking a control at (140, 80) just before a new avatar mounts
  // under that resting pointer (e.g. jumping from Pinned to a thread).
  fireEvent.pointerDown(document.body, { clientX: 140, clientY: 80 });
  fireEvent.mouseDown(document.body, { clientX: 140, clientY: 80 });
  const f = fixture();
  const avatar = screen.getByRole("button", { name: "Avatar" });
  try {
    // Synthetic hover/mousemove at the resting click coordinates must not open.
    fireEvent.mouseEnter(avatar, { clientX: 140, clientY: 80 });
    fireEvent.mouseMove(avatar, {
      clientX: 140,
      clientY: 80,
      movementX: 0,
      movementY: 0,
    });
    await rest();
    expect(
      screen.queryByRole("dialog", { name: "Morgan profile preview" }),
    ).toBeNull();
    // Moving the pointer after mount allows hover to open normally.
    fireEvent.mouseMove(avatar, {
      clientX: 144,
      clientY: 80,
      movementX: 4,
      movementY: 0,
    });
    await rest();
    expect(
      screen.getByRole("dialog", { name: "Morgan profile preview" }),
    ).toBeVisible();
  } finally {
    f.view.unmount();
    f.owner.dispose();
    vi.useRealTimers();
  }
});

it("updates the preview clock and offset with Appearance preferences", async () => {
  const f = fixture(false, undefined, true, "Pacific/Kiritimati");
  try {
    act(() =>
      setClockPreference({ hourCycle: "h23", localTimeDetails: false }),
    );
    await userEvent.setup().tab();
    const preview = await screen.findByRole("button", { name: "View profile" });
    expect(preview).toHaveAccessibleDescription(/Morgan.*\d+:\d\d/);
    expect(preview).not.toHaveAccessibleDescription(/AM|PM|ahead|Kiritimati/i);
    act(() => setClockPreference({ hourCycle: "h12", localTimeDetails: true }));
    expect(preview).toHaveAccessibleDescription(/(AM|PM).*ahead/i);
    // The full profile names the zone; the preview keeps to the clock.
    expect(preview).not.toHaveAccessibleDescription(/Kiritimati/i);
  } finally {
    f.view.unmount();
    f.owner.dispose();
    setClockPreference({ hourCycle: "system", localTimeDetails: true });
  }
});
