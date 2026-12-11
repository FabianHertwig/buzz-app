// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { writeView } from "../../shared/view-state";
import {
  savedPinnedSidebarChannels,
  savedPinnedSidebarPages,
  savedPinnedSidebarSections,
  setPinnedSidebarChannel,
  setPinnedSidebarPage,
  setPinnedSidebarSection,
  togglePinnedSidebarChannel,
  togglePinnedSidebarPage,
  togglePinnedSidebarSection,
  usePinnedSidebarChannels,
  usePinnedSidebarPages,
  usePinnedSidebarSections,
} from "./sidebar-pins";

afterEach(() => {
  localStorage.clear();
});

describe("sidebar-pins", () => {
  it("persists pinned pages in insertion order and ignores malformed storage", () => {
    expect(savedPinnedSidebarPages()).toEqual([]);

    togglePinnedSidebarPage("buzz.inbox/inbox");
    togglePinnedSidebarPage("buzz.reminders/reminders");
    expect(savedPinnedSidebarPages()).toEqual([
      "buzz.inbox/inbox",
      "buzz.reminders/reminders",
    ]);

    setPinnedSidebarPage("buzz.inbox/inbox", true);
    expect(savedPinnedSidebarPages()).toEqual([
      "buzz.inbox/inbox",
      "buzz.reminders/reminders",
    ]);

    togglePinnedSidebarPage("buzz.inbox/inbox");
    expect(savedPinnedSidebarPages()).toEqual(["buzz.reminders/reminders"]);

    writeView("shell", "sidebar:pinned-pages", [
      123,
      "",
      "  ",
      "buzz.inbox/inbox",
      "buzz.inbox/inbox",
    ]);
    expect(savedPinnedSidebarPages()).toEqual(["buzz.inbox/inbox"]);
  });

  it("scopes pinned channels and sections per community", () => {
    togglePinnedSidebarChannel("community-a", "chan-1");
    togglePinnedSidebarChannel("community-b", "chan-2");
    togglePinnedSidebarSection("community-a", "starred");
    togglePinnedSidebarSection("community-b", "channels");

    expect(savedPinnedSidebarChannels("community-a")).toEqual(["chan-1"]);
    expect(savedPinnedSidebarChannels("community-b")).toEqual(["chan-2"]);
    expect(savedPinnedSidebarChannels(undefined)).toEqual([]);
    expect(savedPinnedSidebarSections("community-a")).toEqual(["starred"]);
    expect(savedPinnedSidebarSections("community-b")).toEqual(["channels"]);
    expect(savedPinnedSidebarSections(undefined)).toEqual([]);

    setPinnedSidebarChannel("community-a", "chan-1", false);
    setPinnedSidebarSection("community-a", "starred", false);
    expect(savedPinnedSidebarChannels("community-a")).toEqual([]);
    expect(savedPinnedSidebarChannels("community-b")).toEqual(["chan-2"]);
    expect(savedPinnedSidebarSections("community-a")).toEqual([]);
    expect(savedPinnedSidebarSections("community-b")).toEqual(["channels"]);
  });

  it("updates React hooks when pins change", () => {
    const pages = renderHook(() => usePinnedSidebarPages());
    expect(pages.result.current.pinned).toEqual([]);
    expect(pages.result.current.isPinned("buzz.inbox/inbox")).toBe(false);

    act(() => pages.result.current.toggle("buzz.inbox/inbox"));
    expect(pages.result.current.pinned).toEqual(["buzz.inbox/inbox"]);
    expect(pages.result.current.isPinned("buzz.inbox/inbox")).toBe(true);

    const channels = renderHook(() => usePinnedSidebarChannels("community-a"));
    act(() => channels.result.current.toggle("chan-42"));
    expect(channels.result.current.pinned).toEqual(["chan-42"]);
    expect(channels.result.current.isPinned("chan-42")).toBe(true);

    const sections = renderHook(() => usePinnedSidebarSections("community-a"));
    act(() => sections.result.current.toggle("group:work"));
    expect(sections.result.current.pinned).toEqual(["group:work"]);
    expect(sections.result.current.isPinned("group:work")).toBe(true);
  });
});
