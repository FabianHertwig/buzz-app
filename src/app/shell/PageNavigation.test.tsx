// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { RegisteredPage } from "../../features/pages/service";
import { ACTIVITY_PAGE, ActivityEmojiContext } from "./activity-context";
import { PageNavigation } from "./PageNavigation";

afterEach(cleanup);

const activity: RegisteredPage = {
  key: ACTIVITY_PAGE,
  pluginId: "buzz.inbox",
  id: "inbox",
  title: "Activity",
  revision: "bundled",
  primary: true,
  component: () => null,
};

it("swaps the sidebar Activity row's bell for the latest reaction emoji", () => {
  const row = (emoji?: { content: string; active: boolean }) => (
    <ActivityEmojiContext value={emoji}>
      <PageNavigation
        pages={[activity]}
        selected="buzz.channels/channels"
        onSelect={() => {}}
      />
    </ActivityEmojiContext>
  );
  const view = render(row());
  const button = screen.getByRole("button", { name: "Activity" });
  expect(button.querySelector("svg")).toBeInTheDocument();
  expect(button.querySelector("[data-active]")).toBeNull();

  view.rerender(row({ content: "🎉", active: true }));
  // The emoji is decoration; the row keeps its name.
  expect(screen.getByRole("button", { name: "Activity" })).toBe(button);
  expect(button.querySelector("[data-active]")).toHaveTextContent("🎉");
});

it("pins and unpins a page row from its action button and context menu without selecting it", async () => {
  const user = userEvent.setup();
  const select = vi.fn();
  function Harness() {
    const [pinned, setPinned] = useState(false);
    return (
      <PageNavigation
        pages={[activity]}
        selected="buzz.channels/channels"
        onSelect={select}
        stickyPins={{
          isPinned: () => pinned,
          toggle: () => setPinned((current) => !current),
        }}
      />
    );
  }
  render(<Harness />);

  const activityButton = screen.getByRole("button", { name: "Activity" });
  await user.hover(activityButton);
  const pinButton = await screen.findByRole("button", {
    name: "Pin Activity to top",
  });
  expect(pinButton).toHaveAttribute("aria-pressed", "false");
  await user.click(pinButton);
  expect(select).not.toHaveBeenCalled();

  const unpinButton = screen.getByRole("button", {
    name: "Unpin Activity from top",
  });
  expect(unpinButton).toHaveAttribute("aria-pressed", "true");

  fireEvent.contextMenu(activityButton);
  const menuItem = await screen.findByRole("menuitem", {
    name: "Unpin from top",
  });
  await user.click(menuItem);
  await user.hover(activityButton);
  expect(
    screen.getByRole("button", { name: "Pin Activity to top" }),
  ).toHaveAttribute("aria-pressed", "false");
});
