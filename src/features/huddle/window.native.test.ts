import { expect, it, vi } from "vitest";
import type { HuddleView } from "./window";

const invoke = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@tauri-apps/api/core", async (actual) => ({
  ...(await actual<typeof import("@tauri-apps/api/core")>()),
  invoke,
  Channel: class {
    onmessage = () => {};
  },
}));
const { nativeHuddleWindow } = await import("./window");

it.each([true, false])(
  "sends requested: %s to huddle_window_open",
  async (requested) => {
    const view: HuddleView = {
      id: "00000000-0000-4000-8000-000000000001",
      title: "Design",
      phase: "incoming",
      muted: false,
      level: 0,
      dark: false,
      participants: [],
    };
    await nativeHuddleWindow.open(view, () => {}, requested);
    // The Rust command requires `requested`; every open fails without it.
    expect(invoke).toHaveBeenLastCalledWith("huddle_window_open", {
      view: { ...view, discussionOpen: false },
      actions: expect.anything(),
      requested,
    });
  },
);
