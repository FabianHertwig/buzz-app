// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { usePlayOnOpen, usePlayWhilePointedAt } from "./use-pointed-play";

afterEach(cleanup);

it("plays for a mouse but never for a touch", () => {
  const { result } = renderHook(() => usePlayWhilePointedAt({}));
  const enter = (pointerType: string) =>
    act(() => result.current[1].onPointerEnter({ pointerType } as never));
  enter("touch");
  expect(result.current[0]).toBeUndefined();
  enter("mouse");
  expect(result.current[0]).toEqual({ over: false });
});

it("plays a new picture by itself, as when it first opened", () => {
  const { result, rerender } = renderHook(
    ({ picture }) => usePlayOnOpen(picture),
    { initialProps: { picture: "first" } },
  );
  const first = result.current[1];
  if (!first) throw new Error("The first picture didn't play");
  first.over = true;
  rerender({ picture: "first" });
  expect(result.current[1]).toBe(first);
  rerender({ picture: "second" });
  expect(result.current[1]).toEqual({ over: false });
});
