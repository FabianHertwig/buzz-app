// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({ isTauri: vi.fn(), invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => native);
const { openConnectionsPage } = await import("./open");

afterEach(() => vi.restoreAllMocks());
const API = "https://builderlab.example/api/goose";
const PAGE = "https://builderlab.example/connections?connection=jira";

it("opens the page in the system browser from the desktop app", async () => {
  native.isTauri.mockReturnValue(true);
  await openConnectionsPage(API, "jira");
  expect(native.invoke).toHaveBeenCalledWith("plugin:opener|open_url", {
    url: PAGE,
  });
});

it("opens a new tab elsewhere without reporting a failure", async () => {
  native.isTauri.mockReturnValue(false);
  // A `noopener` open returns null even when the tab opens.
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  await expect(openConnectionsPage(API, "jira")).resolves.toBeUndefined();
  expect(open).toHaveBeenCalledWith(PAGE, "_blank", "noopener,noreferrer");
});
