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
