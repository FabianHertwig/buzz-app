import { describe, expect, it } from "vitest";
import {
  closePane,
  evenShares,
  fits,
  MAIN_PANE,
  MAX_PANES,
  movePane,
  openBeside,
  parseLayout,
  replacePane,
  resizePair,
  setWidths,
  singlePane,
  stepFocus,
  stepPane,
  visiblePanes,
  type Layout,
  type PaneTarget,
} from "./model";

const scope = { communityOrigin: "https://example.test", viewer: "v" };
const channel = (channelId: string): PaneTarget =>
  ({ version: 1, kind: "conversation", scope, channelId }) as PaneTarget;
const ids = (layout: Layout) => layout.panes.map((pane) => pane.id);

describe("pane layout", () => {
  it("opens beside a pane with an even share and focus", () => {
    const next = openBeside(
      singlePane(),
      MAIN_PANE,
      "after",
      channel("a"),
      "p1",
    );
    expect(next && ids(next)).toEqual([MAIN_PANE, "p1"]);
    expect(next?.shares).toEqual([1, 1]);
    expect(next?.focused).toBe("p1");
    const before = openBeside(
      next as Layout,
      "p1",
      "before",
      channel("b"),
      "p2",
    );
    expect(before && ids(before)).toEqual([MAIN_PANE, "p2", "p1"]);
  });

  it("refuses a pane past the row's limit", () => {
    let layout = singlePane();
    for (let index = 1; index < MAX_PANES; index++)
      layout = openBeside(
        layout,
        MAIN_PANE,
        "after",
        channel(`${index}`),
        `p${index}`,
      ) as Layout;
    expect(
      openBeside(layout, MAIN_PANE, "after", channel("x"), "px"),
    ).toBeUndefined();
  });

  it("replaces an extra pane's content but leaves the main pane to navigation", () => {
    const layout = openBeside(
      singlePane(),
      MAIN_PANE,
      "after",
      channel("a"),
      "p1",
    ) as Layout;
    expect(replacePane(layout, "p1", channel("b")).panes[1]?.target).toEqual(
      channel("b"),
    );
    expect(replacePane(layout, MAIN_PANE, channel("b")).panes[0]).toEqual({
      id: MAIN_PANE,
    });
  });

  it("moves and steps panes, keeping each share", () => {
    let layout = openBeside(
      singlePane(),
      MAIN_PANE,
      "after",
      channel("a"),
      "p1",
    ) as Layout;
    layout = { ...layout, shares: [2, 1] };
    const moved = movePane(layout, "p1", MAIN_PANE, "before");
    expect(ids(moved)).toEqual(["p1", MAIN_PANE]);
    expect(moved.shares).toEqual([1, 2]);
    expect(ids(stepPane(moved, "p1", 1))).toEqual([MAIN_PANE, "p1"]);
    expect(stepPane(moved, "p1", -1)).toBe(moved);
  });

  it("closes a pane, giving its share and focus to a neighbour", () => {
    let layout = openBeside(
      singlePane(),
      MAIN_PANE,
      "after",
      channel("a"),
      "p1",
    ) as Layout;
    layout = { ...layout, shares: [1, 3] };
    const closed = closePane(layout, "p1");
    expect(ids(closed)).toEqual([MAIN_PANE]);
    expect(closed.shares).toEqual([4]);
    expect(closed.focused).toBe(MAIN_PANE);
    expect(closePane(layout, MAIN_PANE)).toBe(layout);
  });

  it("steps focus with wrap-around", () => {
    const layout = openBeside(
      singlePane(),
      MAIN_PANE,
      "after",
      channel("a"),
      "p1",
    ) as Layout;
    expect(stepFocus(layout, 1).focused).toBe(MAIN_PANE);
    expect(stepFocus(stepFocus(layout, 1), 1).focused).toBe("p1");
  });

  it("resizes a pair within its combined share and the minimum", () => {
    expect(resizePair([1, 1], 0, 300, 1000, 200)).toEqual([0.6, 1.4]);
    expect(resizePair([1, 1], 0, 50, 1000, 200)).toEqual([0.4, 1.6]);
    const [left, right] = resizePair([1, 1], 0, 990, 1000, 200);
    expect(left).toBeCloseTo(1.6);
    expect(right).toBeCloseTo(0.4);
    expect(evenShares({ ...singlePane(), shares: [5] }).shares).toEqual([1]);
  });

  it("fits panes by minimum width and shows only the focused one when they don't", () => {
    expect(fits(2, 640, 316, 8)).toBe(true);
    expect(fits(2, 639, 316, 8)).toBe(false);
    const layout = openBeside(
      singlePane(),
      MAIN_PANE,
      "after",
      channel("a"),
      "p1",
    ) as Layout;
    expect(visiblePanes(layout, 1000, 316, 8)).toHaveLength(2);
    expect(visiblePanes(layout, 500, 316, 8).map((pane) => pane.id)).toEqual([
      "p1",
    ]);
  });

  it("parses a saved layout and drops malformed panes", () => {
    const parse = (value: unknown) =>
      value && typeof value === "object" && "channelId" in value
        ? (value as PaneTarget)
        : undefined;
    const saved = {
      panes: [
        { id: MAIN_PANE },
        { id: "p1", target: channel("a") },
        { id: "p2", target: 5 },
      ],
      shares: [1, -3, 1],
      focused: "p2",
    };
    expect(parseLayout(saved, parse)).toEqual({
      panes: [{ id: MAIN_PANE }, { id: "p1", target: channel("a") }],
      shares: [1, 1],
      focused: MAIN_PANE,
      widths: {},
    });
    expect(
      parseLayout({ panes: [{ id: "p1" }], shares: [1] }, parse),
    ).toBeUndefined();
  });

  it("pins dragged widths and returns them to preferred", () => {
    const two = openBeside(
      singlePane(),
      MAIN_PANE,
      "after",
      channel("a"),
      "p1",
    );
    if (!two) throw new Error("no room");
    const pinned = setWidths(two, { [MAIN_PANE]: 700.4, p1: 500 });
    expect(pinned.widths).toEqual({ [MAIN_PANE]: 700, p1: 500 });
    expect(setWidths(pinned, { p1: undefined }).widths).toEqual({
      [MAIN_PANE]: 700,
    });
    expect(closePane(pinned, "p1").widths).toEqual({ [MAIN_PANE]: 700 });
    expect(evenShares(pinned).widths).toEqual({});
  });
});
