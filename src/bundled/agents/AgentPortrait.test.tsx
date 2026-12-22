// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { stubAnimationPlays } from "../../features/profiles/avatar-animation-testing";
import { newAvatarPlay } from "../../features/profiles/avatar-play";
import { AgentCard, AgentPortrait } from "./AgentCard";

const relay = "https://relay.example.test";
const poster = `${relay}/media/${"a".repeat(64)}.png`;
const animation = `${relay}/media/${"b".repeat(64)}.png`;
const portrayed = (animation: string) => ({
  name: "Ada",
  picture: `${poster}#buzz-anim=${encodeURIComponent(animation)}`,
});
const agent = portrayed(animation);
const proxied = (url: string) =>
  `/api/relay/${encodeURIComponent(relay)}/media?url=${encodeURIComponent(url)}`;
const still = proxied(poster.replace(/\.png$/, ".thumb.webp"));

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(HTMLImageElement.prototype, "decode");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// Checked animations are remembered, so each test serves its own.
function setup(animation: string) {
  // The relay serves the animation as a fitting APNG.
  const apng = readFileSync("tests/fixtures/attachment-media/animated.png");
  const fetcher = vi.fn(async (url: string) =>
    url === proxied(animation) ? new Response(apng) : Response.json({}),
  );
  vi.stubGlobal("fetch", fetcher);
  HTMLImageElement.prototype.decode = () => Promise.resolve();
  const plays = stubAnimationPlays();
  return {
    plays,
    downloads: () =>
      fetcher.mock.calls.filter(([url]) => url === proxied(animation)).length,
  };
}
const playing = (container: HTMLElement) =>
  container.querySelector("img[data-avatar-animation]");

it("plays an uploaded animation once over its still when asked", async () => {
  const { plays } = setup(animation);
  const { container } = render(
    <AgentPortrait agent={agent} community={relay} play={newAvatarPlay()} />,
  );
  await waitFor(() =>
    expect(playing(container)).toHaveProperty("src", plays[0]),
  );
  expect(playing(container)?.hasAttribute("data-ending")).toBe(false);
  // The still stays underneath to fade back to.
  expect(container.querySelector(`img[src="${still}"]`)).not.toBeNull();
});

it("keeps the small still, and fetches no animation, elsewhere", async () => {
  const { downloads } = setup(animation);
  const { container } = render(
    <AgentPortrait agent={agent} community={relay} />,
  );
  await waitFor(() =>
    expect(container.querySelector("img")?.getAttribute("src")).toBe(still),
  );
  await act(() => new Promise((settled) => setTimeout(settled, 20)));
  expect(downloads()).toBe(0);
  expect(playing(container)).toBeNull();
});

it("plays a card's animation only while it is pointed at, from the start on each visit", async () => {
  const visited = `${relay}/media/${"c".repeat(64)}.png`;
  const { plays, downloads } = setup(visited);
  const { container } = render(
    <AgentCard agent={portrayed(visited)} community={relay}>
      <button type="button">Message</button>
    </AgentCard>,
  );
  const card = container.firstElementChild as HTMLElement;
  await act(() => new Promise((settled) => setTimeout(settled, 20)));
  // A list of cards stays light: nothing downloads before a visit.
  expect(downloads()).toBe(0);
  fireEvent.pointerOver(card);
  await waitFor(() =>
    expect(playing(container)).toHaveProperty("src", plays[0]),
  );
  // A resting pointer never replays it: WebKit reports the artwork changing
  // beneath it as a fresh arrival from nowhere.
  fireEvent.pointerOver(card.querySelector("img") as HTMLElement, {
    relatedTarget: null,
  });
  await act(() => new Promise((settled) => setTimeout(settled, 20)));
  expect(plays).toHaveLength(1);
  // Leaving early fades back at once.
  fireEvent.pointerOut(card, { relatedTarget: document.body });
  expect(playing(container)?.hasAttribute("data-ending")).toBe(true);
  // Keyboard focus counts as a visit, and plays its own copy again.
  act(() => screen.getByRole("button", { name: "Message" }).focus());
  await waitFor(() =>
    expect(playing(container)).toHaveProperty("src", plays[1]),
  );
  expect(playing(container)?.hasAttribute("data-ending")).toBe(false);
  // A pointer arriving while it has focus starts it again.
  fireEvent.pointerOver(card);
  await waitFor(() =>
    expect(playing(container)).toHaveProperty("src", plays[2]),
  );
  expect(downloads()).toBe(1);
});

it("plays a card again on each hover after a click, and fades when the pointer leaves", async () => {
  const clicked = `${relay}/media/${"d".repeat(64)}.png`;
  const { plays } = setup(clicked);
  const user = userEvent.setup();
  const { container } = render(
    <AgentCard agent={portrayed(clicked)} community={relay}>
      <button type="button">Message</button>
    </AgentCard>,
  );
  const button = screen.getByRole("button", { name: "Message" });
  await user.hover(button);
  await waitFor(() =>
    expect(playing(container)).toHaveProperty("src", plays[0]),
  );
  // A click leaves focus on the card, but isn't a keyboard visit.
  await user.click(button);
  await user.unhover(button);
  expect(playing(container)?.hasAttribute("data-ending")).toBe(true);
  await user.hover(button);
  await waitFor(() =>
    expect(playing(container)).toHaveProperty("src", plays[1]),
  );
  expect(playing(container)?.hasAttribute("data-ending")).toBe(false);
});
