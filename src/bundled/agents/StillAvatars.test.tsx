// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentAvatarArtworkProvider } from "../../features/agents/AgentAvatarArtworkProvider";
import { animateAvatarsPreference } from "../../features/profiles/animate-avatars-preference";
import { ProfileBackdrop } from "../../shared/design-system/ui/ProfileBackdrop";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { AgentCard } from "./AgentCard";

// A GIF of two frames.
const inline =
  "data:image/gif;base64,R0lGODlhAQABAAAAACwAAAAAAQABAAACAkwBACwAAAAAAQABAAACAkwBADs=";
const stillPng =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y79d4sAAAAASUVORK5CYII=";
const relay = "https://relay.example.test";
const stored = `${relay}/media/${"a".repeat(64)}.gif`;
const external = "https://elsewhere.example/ada.gif";
const drawImage = vi.fn();
/** Every element's box: jsdom lays nothing out. */
let box = 32;

beforeEach(() => {
  drawImage.mockReset();
  box = 32;
  vi.stubGlobal("devicePixelRatio", 2);
  for (const side of ["clientWidth", "clientHeight"] as const)
    vi.spyOn(HTMLElement.prototype, side, "get").mockImplementation(() => box);
  for (const side of ["naturalWidth", "naturalHeight"] as const)
    vi.spyOn(HTMLImageElement.prototype, side, "get").mockReturnValue(4096);
  vi.stubGlobal("matchMedia", () =>
    Object.assign(new EventTarget(), { matches: false }),
  );
  vi.stubGlobal("fetch", async () => Response.json({}));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage,
  } as never);
});
afterEach(() => {
  cleanup();
  act(() => animateAvatarsPreference.set(true));
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** An agent's card, and the backdrop its details page draws. */
function show(picture: string) {
  const { container } = render(
    <AgentAvatarArtworkProvider>
      <AgentCard agent={{ name: "Ada", picture }} community={relay}>
        <button type="button">Message</button>
      </AgentCard>
      <ProfileBackdrop src={picture} />
    </AgentAvatarArtworkProvider>,
  );
  for (const image of container.querySelectorAll("img")) fireEvent.load(image);
  return {
    container,
    live: () =>
      [...container.querySelectorAll<HTMLElement>("img, [style]")].filter(
        (node) =>
          node.getAttribute("src") === picture ||
          node.style.backgroundImage.includes(picture),
      ).length,
    frames: () => container.querySelectorAll('canvas[data-loaded="true"]'),
  };
}

it.each(["https://elsewhere.example/ada.gif", inline])(
  "with Animate avatars off, draws only the first frame of %s",
  (picture) => {
    animateAvatarsPreference.set(false);
    const { container, live, frames } = show(picture);
    expect(live()).toBe(0);
    expect(frames().length).toBeGreaterThanOrEqual(2);
    expect(drawImage).toHaveBeenCalledTimes(frames().length);
    expect(container.querySelector("[data-avatar-fallback]")).toBeNull();
    // Turned back on, the picture shows as it did.
    act(() => animateAvatarsPreference.set(true));
    expect(live()).toBeGreaterThanOrEqual(2);
    expect(container.querySelector("canvas")).toBeNull();
  },
);

it("shows initials when the frame can't be drawn", () => {
  animateAvatarsPreference.set(false);
  drawImage.mockImplementation(() => {
    throw new DOMException("Broken", "InvalidStateError");
  });
  const { container, live, frames } = show("https://elsewhere.example/ada.gif");
  expect(live()).toBe(0);
  expect(frames()).toHaveLength(0);
  expect(container.querySelector("[data-avatar-fallback]")).toHaveTextContent(
    "A",
  );
});

it("draws nothing with Animate avatars on, or for a picture the relay stills", async () => {
  expect(show("https://elsewhere.example/ada.gif").live()).toBeGreaterThan(1);
  cleanup();
  animateAvatarsPreference.set(false);
  const { container } = render(
    <AgentAvatarArtworkProvider>
      <AgentCard agent={{ name: "Ada", picture: stored }} community={relay}>
        <button type="button">Message</button>
      </AgentCard>
    </AgentAvatarArtworkProvider>,
  );
  await vi.waitFor(() =>
    expect(container.querySelector("img")).toBeInTheDocument(),
  );
  expect(container.querySelector("canvas")).toBeNull();
  expect(drawImage).not.toHaveBeenCalled();
});

it.each([stillPng, "https://elsewhere.example/ada"])(
  "leaves a picture not known to move as it is: %s",
  (src) => {
    animateAvatarsPreference.set(false);
    const { container, live } = show(src);
    expect(live()).toBeGreaterThanOrEqual(2);
    expect(container.querySelector("canvas")).toBeNull();
  },
);

const fresh = () => `${external}?${++count}`;
let count = 0;
const avatar = (loading?: "lazy") => (
  <AgentAvatarArtworkProvider>
    <Avatar
      // Its own source: one that loaded or failed before is remembered.
      src={fresh()}
      alt="Ada"
      fallback="Ada"
      {...(loading && { loading })}
    />
  </AgentAvatarArtworkProvider>
);
const picture = (container: HTMLElement) => {
  const image = container.querySelector("img");
  if (!image) throw new Error("Missing picture");
  return image;
};

it("draws a frame no larger than it is shown, again when that changes, and frees it", () => {
  let resize = () => {};
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(changed: () => void) {
        resize = changed;
      }
      observe() {}
      disconnect() {}
    },
  );
  animateAvatarsPreference.set(false);
  const { container, unmount } = render(avatar());
  fireEvent.load(picture(container));
  const canvas = container.querySelector("canvas");
  if (!canvas) throw new Error("Missing frame");
  expect([canvas.width, canvas.height]).toEqual([64, 64]);
  // A pixel or two of change isn't worth another draw.
  box = 34;
  act(() => resize());
  expect(drawImage).toHaveBeenCalledOnce();
  box = 100;
  act(() => resize());
  expect([canvas.width, canvas.height]).toEqual([200, 200]);
  unmount();
  expect(canvas.width).toBe(0);
});

it("leaves a lazy picture to the browser, drawing nothing until it loads", () => {
  animateAvatarsPreference.set(false);
  const { container } = render(avatar("lazy"));
  // The browser defers it only while it is lazy and laid out.
  expect(picture(container)).toHaveAttribute("loading", "lazy");
  expect(picture(container)).not.toHaveAttribute("hidden");
  expect(drawImage).not.toHaveBeenCalled();
  fireEvent.load(picture(container));
  expect(drawImage).toHaveBeenCalledOnce();
});

it("shows initials when an external picture can't load", () => {
  animateAvatarsPreference.set(false);
  const { container } = render(avatar());
  fireEvent.error(picture(container));
  expect(container.querySelector("[data-avatar-fallback]")).toHaveTextContent(
    "A",
  );
  expect(picture.bind(null, container)).toThrow();
  expect(drawImage).not.toHaveBeenCalled();
});

it("waits as long as any avatar before showing initials", () => {
  vi.useFakeTimers();
  try {
    animateAvatarsPreference.set(false);
    const { container } = render(avatar());
    const initials = () => container.querySelector("[data-avatar-fallback]");
    act(() => vi.advanceTimersByTime(149));
    expect(initials()).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(initials()).toHaveTextContent("A");
    fireEvent.load(picture(container));
    expect(initials()).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});
