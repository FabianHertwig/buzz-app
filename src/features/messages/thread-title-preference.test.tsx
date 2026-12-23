// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import {
  setThreadTitlePresentation,
  useThreadTitlePresentation,
} from "./thread-title-preference";

afterEach(() => {
  cleanup();
  localStorage.clear();
});
it.each([
  ["channel", "gutter", "rows"],
  ["solo", "rows", "gutter"],
] as const)(
  "keeps %s presentation local to the viewer, community and channel",
  (kind, initial, choice) => {
    const usePresentation = () =>
      useThreadTitlePresentation("community:viewer", "one", kind);
    const first = renderHook(usePresentation);
    const peer = renderHook(usePresentation);
    const elsewhere = renderHook(() => [
      useThreadTitlePresentation("community:other-viewer", "one", kind),
      useThreadTitlePresentation("other-community:viewer", "one", kind),
      useThreadTitlePresentation("community:viewer", "two", kind),
    ]);
    expect(first.result.current).toBe(initial);
    act(() => {
      setThreadTitlePresentation("community:viewer", "one", choice);
    });
    expect(first.result.current).toBe(choice);
    expect(peer.result.current).toBe(choice);
    expect(elsewhere.result.current).toEqual([initial, initial, initial]);
    first.unmount();
    const reopened = renderHook(usePresentation);
    expect(reopened.result.current).toBe(choice);
  },
);
