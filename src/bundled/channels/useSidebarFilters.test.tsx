// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ChannelSummary } from "../../features/relay/contracts";
import { createRelaySession } from "../../features/relay/session";
import type { UnreadCapability } from "../../features/relay/unread";
import { sidebarSections } from "./sidebar-sections";
import {
  SIDEBAR_ACTIVE_WINDOW,
  useSidebarFilters,
  type SidebarFilter,
} from "./useSidebarFilters";

const none = new Set<string>();
const relay = createRelaySession(null);
const noUnreads = relay.session.unread;

/** Unreads where `unread` lists the channels with ordinary unread messages. */
const unreadsOf = (unread: ReadonlySet<string>): UnreadCapability => ({
  ...noUnreads,
  snapshot: (target) => {
    const { row: _, ...state } = noUnreads.snapshot(target);
    return target.kind === "channel" && unread.has(target.channelId)
      ? { ...state, observedCount: 1, attentionCount: 0 }
      : noUnreads.snapshot(target);
  },
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const rowsOf = (
  result: { current: ReturnType<typeof useSidebarFilters> },
  key = "channels",
) =>
  result.current
    .find((section) => section.key === key)
    ?.rows.map(({ id }) => id);

it("keeps the open conversation and ones that need you, and expires idle activity", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-16T12:00:00Z"));
  const now = Date.now() / 1000;
  const roster: ChannelSummary[] = [
    {
      id: "old",
      name: "Old",
      lastActivityAt: now - SIDEBAR_ACTIVE_WINDOW / 1000,
    },
    {
      id: "fresh",
      name: "Fresh",
      lastActivityAt: now - SIDEBAR_ACTIVE_WINDOW / 1000 + 1,
    },
    { id: "waiting", name: "Waiting", lastActivityAt: 1 },
    { id: "quiet", name: "Quiet", lastActivityAt: 1 },
  ];
  const sections = sidebarSections(roster);
  const { result, rerender, unmount } = renderHook(
    ({ current, mode }) =>
      useSidebarFilters(
        sections,
        { channels: mode },
        current,
        new Set(["waiting"]),
        noUnreads,
        undefined,
      ),
    { initialProps: { current: "old", mode: "active" as SidebarFilter } },
  );
  expect(rowsOf(result)).toEqual(["fresh", "old", "waiting"]);
  act(() => {
    vi.advanceTimersByTime(1000);
  });
  expect(rowsOf(result)).toEqual(["old", "waiting"]);
  rerender({ current: "quiet", mode: "active" });
  expect(rowsOf(result)).toEqual(["quiet", "waiting"]);
  expect(
    result.current
      .find(({ key }) => key === "channels")
      ?.hiddenRows.map(({ id }) => id),
  ).toEqual(["fresh", "old"]);
  rerender({ current: "quiet", mode: "all" });
  expect(rowsOf(result)).toEqual(["fresh", "old", "quiet", "waiting"]);
  expect(result.current.find(({ key }) => key === "channels")?.allRows).toEqual(
    sections.find(({ key }) => key === "channels")?.rows,
  );
  unmount();
  expect(vi.getTimerCount()).toBe(0);
});

it("reschedules activity deadlines beyond the browser timeout limit", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-16T12:00:00Z"));
  const sections = sidebarSections([
    { id: "fresh", name: "Fresh", lastActivityAt: Date.now() / 1000 },
  ]);
  const { result, unmount } = renderHook(() =>
    useSidebarFilters(
      sections,
      { channels: "active" },
      undefined,
      none,
      noUnreads,
      undefined,
    ),
  );
  act(() => {
    vi.advanceTimersByTime(2_147_483_647);
  });
  expect(rowsOf(result)).toHaveLength(1);
  act(() => {
    vi.advanceTimersByTime(SIDEBAR_ACTIVE_WINDOW - 2_147_483_647);
  });
  expect(rowsOf(result)).toHaveLength(0);
  unmount();
});

it("uses each section's saved window", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-16T12:00:00Z"));
  const age = 7 * 86400;
  const sections = sidebarSections([
    { id: "old", name: "Old", lastActivityAt: Date.now() / 1000 - age - 1 },
  ]);
  const { result, rerender, unmount } = renderHook(
    ({ seconds }) =>
      useSidebarFilters(
        sections,
        { channels: "active" },
        undefined,
        none,
        noUnreads,
        undefined,
        { channels: seconds },
      ),
    { initialProps: { seconds: age } },
  );
  expect(rowsOf(result)).toEqual([]);
  rerender({ seconds: 14 * 86400 });
  expect(rowsOf(result)).toEqual(["old"]);
  unmount();
});

it("preserves unknown activity until a successful read", () => {
  const sections = sidebarSections([
    { id: "old", name: "Old", lastActivityAt: 1 },
    { id: "unknown", name: "Unknown" },
    { id: "quiet", name: "Quiet", activityKnown: true },
  ]);
  const { result, rerender, unmount } = renderHook(
    ({ ready }) =>
      useSidebarFilters(
        sections,
        { channels: "active" },
        undefined,
        none,
        noUnreads,
        undefined,
        {},
        ready,
      ),
    { initialProps: { ready: false } },
  );
  expect(rowsOf(result)).toEqual(["unknown"]);
  rerender({ ready: true });
  expect(rowsOf(result)).toEqual([]);
  unmount();
});

it("shows only unreads, keeping the open conversation and ones that need you", () => {
  const unread = new Set(["unread", "muted", "muted-dm"]);
  const sections = sidebarSections([
    { id: "read", name: "Read" },
    { id: "unread", name: "Unread" },
    { id: "waiting", name: "Waiting" },
    { id: "open", name: "Open" },
    { id: "muted", name: "Muted" },
    { id: "muted-dm", name: "Muted DM", channelType: "dm" },
  ]);
  const { result, rerender, unmount } = renderHook(
    ({ unread, mode }) =>
      useSidebarFilters(
        sections,
        { channels: mode, dms: mode },
        "open",
        new Set(["waiting"]),
        unread,
        ["muted", "muted-dm"],
      ),
    {
      initialProps: {
        unread: unreadsOf(unread),
        mode: "unreads" as SidebarFilter,
      },
    },
  );
  // A muted channel's ordinary messages leave its row quiet; a DM's don't.
  expect(rowsOf(result)).toEqual(["open", "unread", "waiting"]);
  expect(rowsOf(result, "dms")).toEqual(["muted-dm"]);
  rerender({ unread: unreadsOf(new Set()), mode: "unreads" });
  expect(rowsOf(result)).toEqual(["open", "waiting"]);
  rerender({ unread: unreadsOf(new Set()), mode: "all" });
  expect(rowsOf(result)).toEqual([
    "muted",
    "open",
    "read",
    "unread",
    "waiting",
  ]);
  unmount();
});
