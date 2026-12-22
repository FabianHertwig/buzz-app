// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { stubAvatarBrowserApis } from "../agents/avatar-testing";
stubAvatarBrowserApis();
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRelaySession } from "../relay/session";
import { TeamPeek } from "./TeamPeek";
import { profileTarget } from "./target";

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
  Reflect.deleteProperty(HTMLElement.prototype, "showPopover");
});

const ada = "a".repeat(64);
const bix = "b".repeat(64);
const names: Record<string, string> = { [ada]: "Ada", [bix]: "Bix" };

function fixture(teamTarget?: string) {
  const onOpen = vi.fn(() => true);
  render(
    <TeamPeek
      trigger={<button type="button">@Spy Kids</button>}
      name="Spy Kids"
      // A repeated member is one row.
      members={[ada, bix, ada]}
      session={createRelaySession(null).session}
      channelId="source"
      teamTarget={teamTarget}
      resolveName={(pubkey, fallback) => names[pubkey] ?? fallback}
      onOpen={onOpen}
    />,
  );
  vi.spyOn(
    screen.getByRole("button", { name: "@Spy Kids" }),
    "getBoundingClientRect",
  ).mockReturnValue(new DOMRect(100, 100, 80, 20));
  return onOpen;
}

it("lists the tagged agents on focus and opens the one chosen", async () => {
  const onOpen = fixture();
  const user = userEvent.setup();
  await user.tab();
  const preview = await screen.findByRole("dialog", {
    name: "Spy Kids team preview",
  });
  expect(
    within(preview)
      .getAllByRole("button")
      .map((row) => row.getAttribute("aria-label")),
  ).toEqual(["View Ada profile", "View Bix profile"]);
  await user.click(
    within(preview).getByRole("button", { name: "View Bix profile" }),
  );
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(
    profileTarget(bix, { agent: true }),
  );
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("offers the team's page only to a viewer who can open it", async () => {
  const onOpen = fixture("buzz://agents?team=1");
  const user = userEvent.setup();
  await user.tab();
  await user.click(await screen.findByRole("button", { name: "View team" }));
  expect(onOpen).toHaveBeenCalledExactlyOnceWith("buzz://agents?team=1");
});
