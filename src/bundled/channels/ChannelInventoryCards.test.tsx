// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PrimarySidebar } from "../../app/shell/sidebar-section-testing";
import { ChannelNavigationProvider } from "../../features/channel-navigation/ChannelNavigationState";
import { createNavigationController } from "../../features/navigation/controller";
import { createMemoryHistory } from "../../features/navigation/history";
import type { OpenTarget } from "../../features/navigation/targets";
import type { ChannelList } from "../../features/relay/contracts";
import type { RelayData, RelaySnapshot } from "../../features/relay/service";
import { createRelaySession } from "../../features/relay/session";
import type { SidebarPreferences } from "../../features/relay/sidebar-preferences";
import { createSidebarPreferencesStore } from "../../features/relay/sidebar-preferences-store";
import { ToastProvider } from "../../shared/design-system/ui/Toast";

// The once-per-device sidebar tour is covered by its own tests.
vi.mock("./SidebarTour", () => ({ SidebarTour: () => null }));

const disposers: (() => void)[] = [];
beforeEach(() => {
  // jsdom has no layout; browser journeys own geometry. Only supply the API.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
  localStorage.clear();
  vi.unstubAllGlobals();
});

const viewer = "a".repeat(64);

/** Work holds alpha and delta, Eng holds beta; gamma stays under Channels. */
async function sidebar() {
  const saved: SidebarPreferences = {
    sections: [
      { id: "work", name: "Work", order: 0 },
      { id: "eng", name: "Eng", order: 1 },
    ],
    assignments: { alpha: "work", delta: "work", beta: "eng" },
    starred: [],
    muted: [],
  };
  const preferences = createSidebarPreferencesStore({
    read: vi.fn(async () => saved),
    available: true,
    write: vi.fn(async () => saved),
    writeStar: vi.fn(async () => []),
    renameSection: vi.fn(async () => saved),
  });
  disposers.push(() => preferences.dispose());
  await preferences.queries.ensure();
  const owner = createRelaySession(null);
  disposers.push(() => owner.dispose());
  let list: ChannelList = {
    status: "ready",
    activityStatus: "unavailable",
    channels: ["alpha", "beta", "gamma", "delta"].map((id) => ({
      id,
      name: id,
      channelType: "stream",
      space: "collaborative",
    })),
  };
  const listeners = new Set<() => void>();
  const session = {
    ...owner.session,
    scope: `https://relay.test:${viewer}`,
    viewer,
    sidebarPreferences: preferences.queries,
    live: {
      ...owner.session.live,
      snapshot: () => ({
        ...owner.session.live.snapshot(),
        roster: { state: "verified" as const },
      }),
    },
    channels: {
      ...owner.session.channels,
      list: () => list,
      ensureList() {},
      subscribeList(listener: () => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  };
  const snapshot: RelaySnapshot = {
    status: "ready",
    scope: session.scope,
    viewer,
    generation: 1,
    session,
  };
  const relay = {
    snapshot: () => snapshot,
    subscribe: () => () => {},
    retry() {},
    tryAgain() {},
    disconnect() {},
    async clearCache() {},
  } satisfies RelayData;
  const target = (channelId: string): OpenTarget => ({
    version: 1,
    kind: "conversation",
    channelId,
    scope: { viewer, communityOrigin: "https://relay.test" },
  });
  const navigator = createNavigationController(
    createMemoryHistory(),
  ).navigation;
  const open = (channelId: string) => {
    act(() => {
      void navigator.open(target(channelId));
    });
  };
  void navigator.open(target("alpha"));
  function SidebarView() {
    const current = useSyncExternalStore(
      navigator.subscribe,
      () => navigator.snapshot().entry.target,
    );
    return (
      <ToastProvider>
        <ChannelNavigationProvider relay={relay}>
          <PrimarySidebar relay={relay} navigator={navigator} target={current}>
            <nav aria-label="Pages" />
          </PrimarySidebar>
        </ChannelNavigationProvider>
      </ToastProvider>
    );
  }
  const view = () => <SidebarView />;
  // Like the store: changed summaries are replaced, the rest keep identity.
  const publish = (id: string, change: Partial<ChannelList["channels"][0]>) =>
    act(() => {
      list = {
        ...list,
        channels: list.channels.map((channel) =>
          channel.id === id ? { ...channel, ...change } : channel,
        ),
      };
      for (const listener of listeners) listener();
    });
  return { view, open, publish };
}

const card = (key: string) => {
  const found = document.querySelector<HTMLElement>(
    `[data-sidebar-section="${key}"]`,
  );
  if (!found) throw new Error(`no ${key} card`);
  return found;
};

it("moves the active row between cards and keeps rows current in each", async () => {
  const h = await sidebar();
  render(h.view());
  await waitFor(() => card("group:work"));
  expect(
    await within(card("group:work")).findByRole("button", { name: "alpha" }),
  ).toHaveAttribute("aria-current", "page");
  expect(
    within(card("channels")).getByRole("button", { name: "gamma" }),
  ).toBeVisible();

  h.open("beta");
  expect(
    within(card("group:eng")).getByRole("button", { name: "beta" }),
  ).toHaveAttribute("aria-current", "page");
  expect(
    within(card("group:work")).getByRole("button", { name: "alpha" }),
  ).not.toHaveAttribute("aria-current");
  expect(
    within(card("channels")).getByRole("button", { name: "gamma" }),
  ).toBeVisible();

  // A change to one card's channel reaches that card without losing sibling rows.
  h.publish("delta", { name: "delta renamed" });
  expect(
    await within(card("group:work")).findByRole("button", {
      name: "delta renamed",
    }),
  ).toBeInTheDocument();
  expect(
    within(card("group:work")).getByRole("button", { name: "alpha" }),
  ).toBeInTheDocument();

  // Handlers in cards that skipped those renders still drive real navigation.
  fireEvent.click(
    within(card("channels")).getByRole("button", { name: "gamma" }),
  );
  await waitFor(() =>
    expect(
      within(card("channels")).getByRole("button", { name: "gamma" }),
    ).toHaveAttribute("aria-current", "page"),
  );
  expect(
    within(card("group:eng")).getByRole("button", { name: "beta" }),
  ).not.toHaveAttribute("aria-current");
});

it("keeps section actions working in cards that skipped a render", async () => {
  const h = await sidebar();
  const user = userEvent.setup();
  render(h.view());
  await waitFor(() => card("group:work"));
  await within(card("group:work")).findByRole("button", { name: "alpha" });
  h.open("gamma");
  h.publish("beta", { name: "beta renamed" });
  await within(card("group:eng")).findByRole("button", {
    name: "beta renamed",
  });

  // Collapse Work, then open it again, from its heading.
  const heading = within(card("group:work")).getByLabelText("Work", {
    selector: "summary",
  });
  fireEvent.click(heading, { detail: 0 });
  await waitFor(() =>
    expect(heading.closest("details")).not.toHaveAttribute("open"),
  );
  fireEvent.click(heading, { detail: 0 });
  await waitFor(() =>
    expect(heading.closest("details")).toHaveAttribute("open"),
  );

  // Rename Eng from its heading and cancel; the editor still answers.
  fireEvent.doubleClick(
    within(card("group:eng")).getByLabelText("Eng", { selector: "summary" }),
  );
  const editor = await within(card("group:eng")).findByRole("textbox");
  expect(editor).toHaveValue("Eng");
  await user.click(editor);
  await user.keyboard("{Escape}");
  await waitFor(() =>
    expect(within(card("group:eng")).queryByRole("textbox")).toBeNull(),
  );
  expect(
    within(card("group:eng")).getByRole("button", { name: "beta renamed" }),
  ).toBeInTheDocument();
});
