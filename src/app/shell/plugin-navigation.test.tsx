// @vitest-environment jsdom
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import type { RegisteredPage } from "../../features/pages/service";
import type { PluginManager } from "../../plugins/manager";
import { writeView } from "../../shared/view-state";
import { usePluginNavigation } from "./plugin-navigation";
import { savedPluginPins } from "./plugin-pins";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const page = (pluginId: string, title: string): RegisteredPage => ({
  key: `${pluginId}/${title.toLowerCase()}`,
  pluginId,
  id: title.toLowerCase(),
  title,
  revision: "bundled",
  component: () => null,
  primary: true,
});

function manager(statuses: Record<string, string>, source = "managed") {
  const snapshot = {
    configuration: {
      status: "ready",
      catalog: {
        plugins: Object.keys(statuses).map((id) => ({
          enabled: true,
          source,
          manifest: { id },
        })),
      },
    },
    activation: Object.fromEntries(
      Object.entries(statuses).map(([id, status]) => [id, { status }]),
    ),
  };
  return {
    subscribe: () => () => {},
    snapshot: () => snapshot,
  } as unknown as PluginManager;
}

test("only a running plugin with a page is pinned when turned on", () => {
  writeView("shell", "plugin-pins", ["fixture.notes"]);
  writeView("shell", "plugin-pins-on", ["fixture.notes"]);
  renderHook(() =>
    usePluginNavigation({
      plugins: manager({
        "fixture.notes": "active",
        "fixture.clock": "active",
        "fixture.broken": "failed",
        "fixture.headless": "active",
      }),
      pages: [
        page("fixture.notes", "Notes"),
        page("fixture.clock", "Clock"),
        page("fixture.broken", "Broken"),
      ],
      selected: "",
      onSelect: () => {},
    }),
  );
  expect(savedPluginPins()).toEqual(["fixture.clock", "fixture.notes"]);
});

test("built-in plugins still starting are default pins, so a first save keeps them", () => {
  const { result } = renderHook(() =>
    usePluginNavigation({
      plugins: manager(
        { "buzz.inbox": "active", "buzz.reminders": "starting" },
        "bundled",
      ),
      pages: [page("buzz.inbox", "Inbox")],
      selected: "",
      onSelect: () => {},
    }),
  );
  expect(result.current.pins).toEqual(["buzz.inbox", "buzz.reminders"]);
});

test("default pins sort by the label shown, and a saved order outlives naming and reopening", () => {
  const plugins = manager(
    { "buzz.bestie": "active", "buzz.workflows": "active" },
    "bundled",
  );
  const pages = [
    page("buzz.workflows", "Workflows"),
    { ...page("buzz.bestie", "Your agent"), key: "buzz.bestie/bestie" },
  ];
  const navigation = (shown?: ReadonlyMap<string, string>) =>
    renderHook(
      ({ shown }) =>
        usePluginNavigation({
          plugins,
          pages,
          selected: "",
          onSelect: () => {},
          shown,
        }),
      { initialProps: { shown } },
    );
  const prompt = new Map([["buzz.bestie/bestie", "Create an agent"]]);
  const named = new Map([["buzz.bestie/bestie", "Zephyr"]]);
  // While the page loads it shows its title; then the creation prompt.
  const loading = navigation();
  expect(loading.result.current.pins).toEqual([
    "buzz.workflows",
    "buzz.bestie",
  ]);
  loading.rerender({ shown: prompt });
  expect(loading.result.current.pins).toEqual([
    "buzz.bestie",
    "buzz.workflows",
  ]);
  // Sorting untouched pins never saves a preference.
  expect(savedPluginPins()).toBeUndefined();
  loading.unmount();
  // Once the person saves an order, naming the agent and reopening keep it.
  writeView("shell", "plugin-pins", ["buzz.bestie", "buzz.workflows"]);
  const reopened = navigation(named);
  expect(reopened.result.current.pins).toEqual([
    "buzz.bestie",
    "buzz.workflows",
  ]);
  expect(savedPluginPins()).toEqual(["buzz.bestie", "buzz.workflows"]);
});
