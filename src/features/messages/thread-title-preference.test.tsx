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
it("keeps title presentation local to the viewer, community and channel", () => {
  const first = renderHook(() =>
    useThreadTitlePresentation("community:viewer", "one"),
  );
  const peer = renderHook(() =>
    useThreadTitlePresentation("community:viewer", "one"),
  );
  const elsewhere = renderHook(() => [
    useThreadTitlePresentation("community:other-viewer", "one"),
    useThreadTitlePresentation("other-community:viewer", "one"),
    useThreadTitlePresentation("community:viewer", "two"),
  ]);
  expect(first.result.current).toBe("gutter");
  act(() => {
    setThreadTitlePresentation("community:viewer", "one", "rows");
  });
  expect(first.result.current).toBe("rows");
  expect(peer.result.current).toBe("rows");
  expect(elsewhere.result.current).toEqual(["gutter", "gutter", "gutter"]);
  first.unmount();
  const reopened = renderHook(() =>
    useThreadTitlePresentation("community:viewer", "one"),
  );
  expect(reopened.result.current).toBe("rows");
});
