// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useComposerSent } from "./useComposerSent";

afterEach(cleanup);

it("records the sent message with the current channel", () => {
  const setSent = vi.fn();
  const view = renderHook(
    ({ channelId }) => useComposerSent(channelId, setSent),
    { initialProps: { channelId: "a" } },
  );
  act(() => view.result.current("one"));
  expect(setSent).toHaveBeenCalledWith({ channelId: "a", id: "one" });
  view.rerender({ channelId: "b" });
  act(() => view.result.current("two"));
  expect(setSent).toHaveBeenLastCalledWith({ channelId: "b", id: "two" });
});
