// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import { SubagentsSetting } from "./SubagentsSetting";
import {
  GOOSE_SUBAGENTS_KEY,
  gooseSubagentsPreference,
  setGooseSubagentsPreference,
} from "./subagents-preference";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  setGooseSubagentsPreference(false);
  localStorage.clear();
});

it("defaults Goose subagents off, persists opt-in, and follows another window's preference", async () => {
  const user = userEvent.setup();
  render(<SubagentsSetting active />, { wrapper: ToastProvider });
  const toggle = () =>
    screen.getByRole("switch", { name: "Allow Goose subagents" });
  expect(toggle()).not.toBeChecked();
  await user.click(toggle());
  expect(gooseSubagentsPreference()).toBe(true);
  expect(localStorage.getItem(GOOSE_SUBAGENTS_KEY)).toBe("on");
  cleanup();
  render(<SubagentsSetting active />, { wrapper: ToastProvider });
  expect(toggle()).toBeChecked();
  act(() => {
    localStorage.removeItem(GOOSE_SUBAGENTS_KEY);
    window.dispatchEvent(
      new StorageEvent("storage", { key: GOOSE_SUBAGENTS_KEY }),
    );
  });
  expect(toggle()).not.toBeChecked();
});

it("keeps an unsaved Goose subagents choice effective and offers retry", async () => {
  const user = userEvent.setup();
  const view = render(<SubagentsSetting active />, { wrapper: ToastProvider });
  const write = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(() => {
      throw new Error("storage unavailable");
    });
  await user.click(
    screen.getByRole("switch", { name: "Allow Goose subagents" }),
  );
  expect(gooseSubagentsPreference()).toBe(true);
  expect(screen.getByRole("dialog")).toHaveTextContent("could not be saved");
  view.rerender(<SubagentsSetting active={false} />);
  await waitFor(() =>
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
  );
  view.rerender(<SubagentsSetting active />);
  expect(await screen.findByRole("dialog")).toHaveTextContent(
    "could not be saved",
  );
  write.mockRestore();
  await user.click(
    screen.getByRole("button", { name: "Retry saving Goose subagents" }),
  );
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(localStorage.getItem(GOOSE_SUBAGENTS_KEY)).toBe("on");
});

it("defaults to off when storage cannot be read", () => {
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("storage unavailable");
  });
  expect(gooseSubagentsPreference()).toBe(false);
});
