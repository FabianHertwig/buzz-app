// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import {
  docsView,
  docsViewState,
  setDocsView,
  subscribeDocsView,
} from "./view-preference";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

it("reads, saves and announces the Docs view, here and from other windows", () => {
  expect(docsView()).toBe("grid");
  const changed = vi.fn();
  const stop = subscribeDocsView(changed);
  setDocsView("list");
  expect(docsView()).toBe("list");
  expect(changed).toHaveBeenCalledTimes(1);
  localStorage.setItem("buzz-docs-view.v1", "grid");
  window.dispatchEvent(
    new StorageEvent("storage", {
      key: "buzz-docs-view.v1",
      storageArea: localStorage,
    }),
  );
  expect(changed).toHaveBeenCalledTimes(2);
  expect(docsView()).toBe("grid");
  stop();
  setDocsView("list");
  expect(changed).toHaveBeenCalledTimes(2);
});

it("keeps a view storage refused in this window, says it isn't saved, and lets a later save replace it", () => {
  const setItem = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
  const changed = vi.fn();
  const stop = subscribeDocsView(changed);
  setDocsView("list");
  expect(changed).toHaveBeenCalledTimes(1);
  expect(docsViewState()).toEqual({
    value: "list",
    unsaved: "Docs couldn’t save the view on this device.",
  });
  // Another window's save replaces it.
  setItem.mockRestore();
  localStorage.setItem("buzz-docs-view.v1", "grid");
  window.dispatchEvent(
    new StorageEvent("storage", {
      key: "buzz-docs-view.v1",
      storageArea: localStorage,
    }),
  );
  expect(docsViewState()).toEqual({ value: "grid" });
  // A storage event for another area is ignored.
  window.dispatchEvent(
    new StorageEvent("storage", { key: null, storageArea: sessionStorage }),
  );
  expect(changed).toHaveBeenCalledTimes(2);
  stop();
});

it("says the view isn't saved when storage can't be read", () => {
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("SecurityError");
  });
  expect(docsViewState()).toEqual({
    value: "grid",
    unsaved: "Docs couldn’t read the saved view on this device.",
  });
});

it("forgets an unsaved view when another window saves, with nothing subscribed", () => {
  const setItem = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
  setDocsView("list");
  expect(docsViewState().unsaved).toBeDefined();
  setItem.mockRestore();
  localStorage.setItem("buzz-docs-view.v1", "grid");
  window.dispatchEvent(
    new StorageEvent("storage", {
      key: "buzz-docs-view.v1",
      storageArea: localStorage,
    }),
  );
  expect(docsViewState()).toEqual({ value: "grid" });
});
