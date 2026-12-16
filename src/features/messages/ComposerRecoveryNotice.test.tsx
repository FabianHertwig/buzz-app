// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  createRecovery,
  RECOVERY_NOTICE_DELAY_MS,
  type RecoverySource,
  type RecoveryStatus,
} from "../relay/recovery";
import { ComposerRecoveryNotice } from "./ComposerRecoveryNotice";

const LINE = "Buzz is having trouble connecting. Retrying automatically.";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("stays quiet for the notice delay, then shows one buttonless line until recovery settles", async () => {
  vi.useFakeTimers();
  let status: RecoveryStatus = "settled";
  const listeners = new Set<() => void>();
  const source: RecoverySource = {
    status: () => status,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    retry() {},
  };
  const set = (next: RecoveryStatus) =>
    act(() => {
      status = next;
      for (const listener of [...listeners]) listener();
    });
  const recovery = createRecovery([source]);
  render(<ComposerRecoveryNotice recovery={recovery} />);
  set("failed");
  // A wake from sleep or a short outage stays silent for 30 seconds.
  expect(RECOVERY_NOTICE_DELAY_MS).toBe(30_000);
  await act(() => vi.advanceTimersByTimeAsync(RECOVERY_NOTICE_DELAY_MS - 1));
  expect(screen.queryByText(LINE)).not.toBeInTheDocument();
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(screen.getByText(LINE)).toBeVisible();
  // The community announces it once; the line is not a live region.
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
  // Recovery retries on its own; there is nothing to press or dismiss.
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
  set("settled");
  await act(() => vi.advanceTimersByTimeAsync(1_000));
  expect(screen.queryByText(LINE)).not.toBeInTheDocument();
  recovery.dispose();
});

it("takes a surface of its own where it floats over the history", async () => {
  vi.useFakeTimers();
  const source: RecoverySource = {
    status: () => "failed",
    subscribe: () => () => {},
    retry() {},
  };
  const recovery = createRecovery([source]);
  render(<ComposerRecoveryNotice recovery={recovery} floating />);
  await act(() => vi.advanceTimersByTimeAsync(RECOVERY_NOTICE_DELAY_MS));
  expect(screen.getByText(LINE).parentElement).toHaveAttribute("data-floating");
  recovery.dispose();
});
