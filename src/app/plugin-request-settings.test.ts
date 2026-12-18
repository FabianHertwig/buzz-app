import { afterEach, expect, it } from "vitest";
import { createNavigationController } from "../features/navigation/controller";
import {
  createMemoryHistory,
  homeTarget,
} from "../features/navigation/history";
import type { OpenTarget } from "../features/navigation/targets";
import { openPluginsForRequest } from "./plugin-request-settings";

const marketplace: OpenTarget = {
  version: 1,
  kind: "page",
  pluginId: "example.market",
  pageId: "market",
};
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});
function setup(start: OpenTarget) {
  const history = createMemoryHistory(homeTarget);
  const host = createNavigationController(history);
  cleanups.push(host.dispose, host.attach());
  const nav = host.navigation;
  const show = async (target: OpenTarget) => {
    const opened = nav.open(target);
    host.complete(nav.snapshot().attempt, { status: "opened" });
    await opened;
  };
  const request = async () => {
    const opening = openPluginsForRequest(nav);
    host.complete(nav.snapshot().attempt, { status: "opened" });
    return opening;
  };
  return { nav, host, show, request, ready: show(start) };
}

it("returns to the page that asked once the request is done", async () => {
  const { nav, request, ready } = setup(marketplace);
  await ready;
  const page = nav.snapshot().entry.id;
  const { status, leave } = await request();
  expect(status).toBe("opened");
  expect(nav.snapshot().entry.target).toMatchObject({ section: "plugins" });
  leave?.();
  expect(nav.snapshot().entry.id).toBe(page);
  expect(nav.snapshot().canGoForward).toBe(false);
});

it.each([
  ["Settings → Plugins", { version: 1, kind: "settings", section: "plugins" }],
  [
    "another Settings section",
    { version: 1, kind: "settings", section: "appearance" },
  ],
] as const)(
  "leaves %s open when the person was already there",
  async (_, target) => {
    const { nav, request, ready } = setup(target);
    await ready;
    const { leave } = await request();
    expect(leave).toBeUndefined();
    expect(nav.snapshot().entry.target.kind).toBe("settings");
  },
);

it("keeps Settings when the person moved on during the review", async () => {
  const { nav, show, request, ready } = setup(marketplace);
  await ready;
  const { leave } = await request();
  const visit = nav.snapshot().entry.id;
  await show({ version: 1, kind: "settings", section: "appearance" });
  leave?.();
  nav.back();
  expect(nav.snapshot().entry.id).toBe(visit);
});

it("keeps Settings reopened with Back and Forward during the review", async () => {
  const { nav, host, request, ready } = setup(marketplace);
  await ready;
  const { leave } = await request();
  const visit = nav.snapshot().entry.id;
  nav.back();
  host.complete(nav.snapshot().attempt, { status: "opened" });
  nav.forward();
  host.complete(nav.snapshot().attempt, { status: "opened" });
  expect(nav.snapshot().entry.id).toBe(visit);
  leave?.();
  expect(nav.snapshot().entry.id).toBe(visit);
});
