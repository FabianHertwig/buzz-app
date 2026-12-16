// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";

const setTheme = vi.fn(() => Promise.resolve());
let tauri = true;
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => tauri }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ setTheme }),
}));

const { syncWindowMaterial } = await import("./window-material");

function appearance(preference: "light" | "dark" | "system") {
  const listeners = new Set<() => void>();
  const state = { preference };
  return {
    snapshot: () => state as never,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(next: "light" | "dark" | "system") {
      state.preference = next;
      for (const listener of listeners) listener();
    },
  };
}

afterEach(() => {
  setTheme.mockClear();
  tauri = true;
});

it("gives the see-through window Buzz's light or dark, and the system's for System", () => {
  const root = document.createElement("html");
  root.dataset.windowTranslucent = "";
  const source = appearance("dark");
  const stop = syncWindowMaterial(source, root);
  expect(setTheme).toHaveBeenLastCalledWith("dark");
  source.set("dark");
  expect(setTheme).toHaveBeenCalledTimes(1);
  source.set("system");
  expect(setTheme).toHaveBeenLastCalledWith(null);
  stop();
  source.set("light");
  expect(setTheme).toHaveBeenCalledTimes(2);
});

it("leaves a solid window and the web build alone", () => {
  syncWindowMaterial(appearance("dark"), document.createElement("html"));
  tauri = false;
  const root = document.createElement("html");
  root.dataset.windowTranslucent = "";
  syncWindowMaterial(appearance("dark"), root);
  expect(setTheme).not.toHaveBeenCalled();
});
