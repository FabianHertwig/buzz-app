import { expect, it } from "vitest";
import {
  type FoldSlot,
  type FoldState,
  solveFold,
  unfolded,
} from "./useToolbarFold";

/** A toolbar: what never leaves, each control's width as it draws now (in
 * leaving order: cost first, emoji last), what each step frees, and the
 * menu button's width. */
type Bar = {
  base: number;
  controls: Record<string, number>;
  steps: Record<string, number>;
  more: number;
  /** Controls whose menu row draws nothing while they're folded. */
  emptyInMenu?: string[];
  /** What each control's width is read short by, as when part of what it
   * draws isn't measured. */
  misread?: Record<string, number>;
  /** What a control's menu row says it shows. */
  shows?: Record<string, string>;
  /** The text scale, as the row's font size. */
  scale?: number;
};
const bar = (): Bar => ({
  base: 120,
  controls: {
    cost: 80,
    workspace: 40,
    model: 60,
    schedule: 30,
    issues: 30,
    voice: 30,
    formatting: 30,
    attach: 30,
    emoji: 30,
  },
  steps: { compact: 50, faces: 24 },
  more: 30,
});
const slots = (toolbar: Bar): FoldSlot[] => {
  const controls = Object.keys(toolbar.controls).map(
    (id): FoldSlot => ({ id, kind: "control" }),
  );
  controls.splice(controls.length - 1, 0, { id: "compact", kind: "step" });
  return [...controls, { id: "faces", kind: "step" }];
};

/** One read of the toolbar as `state` draws it. */
function read(toolbar: Bar, state: FoldState, available: number) {
  const hidden = new Set(state.hidden);
  const live: Record<string, number> = {};
  let natural = toolbar.base;
  for (const [id, width] of Object.entries(toolbar.controls))
    if (!hidden.has(id)) {
      live[id] = width - (toolbar.misread?.[id] ?? 0);
      natural += width;
    }
  for (const [id, width] of Object.entries(toolbar.steps))
    if (!hidden.has(id)) natural += width;
  const folded = Object.keys(toolbar.controls).some((id) => hidden.has(id));
  if (folded) natural += toolbar.more;
  const empty = (toolbar.emptyInMenu ?? []).filter((id) => hidden.has(id));
  return {
    natural,
    available,
    live,
    ...(folded ? { more: toolbar.more } : {}),
    ...(empty.length ? { empty } : {}),
    shows: Object.fromEntries(
      Object.entries(toolbar.shows ?? {}).filter(([id]) => hidden.has(id)),
    ),
    ...(toolbar.scale !== undefined ? { scale: toolbar.scale } : {}),
  };
}

/** Reads until the answer settles, as the hook does before a frame paints,
 * and counts what was hidden after each read. */
function settle(state: FoldState, available: number, toolbar = bar()) {
  const seen: string[] = [];
  for (let reads = 0; reads < 30; reads += 1) {
    const next = solveFold(
      state,
      slots(toolbar),
      read(toolbar, state, available),
    );
    if (next === state) return { state, reads, seen };
    if (next.hidden.join() !== state.hidden.join())
      seen.push(next.hidden.join(","));
    state = next;
  }
  throw new Error("did not settle");
}
// 120 + 360 of controls + 74 of steps.
const full = 554;

it("hides nothing while the full toolbar fits", () => {
  expect(settle(unfolded, full).state.hidden).toEqual([]);
});

it("hides the last two together first, so the menu never holds one", () => {
  // Short by one pixel more than the slack.
  const { state } = settle(unfolded, full - 2);
  expect(state.hidden).toEqual(["cost", "workspace"]);
});

it("then hides one control at a time, only as far as it needs", () => {
  // Cost and workspace free 120 and the menu button takes 30: 90 net.
  expect(settle(unfolded, full - 90).state.hidden).toEqual([
    "cost",
    "workspace",
  ]);
  expect(settle(unfolded, full - 92).state.hidden).toEqual([
    "cost",
    "workspace",
    "model",
  ]);
  expect(settle(unfolded, full - 152).state.hidden).toEqual([
    "cost",
    "workspace",
    "model",
    "schedule",
  ]);
});

it("compacts the pill before the first tool leaves, and drops faces last", () => {
  // Everything but emoji gone: 120 + 30 + 50 + 24 + 30 = 254, with a
  // pixel of slack.
  const pill = settle(unfolded, 252).state.hidden;
  expect(pill.at(-1)).toBe("compact");
  expect(pill).not.toContain("emoji");
  expect(settle(unfolded, 120 + 30 + 24 + 30).state.hidden.at(-1)).toBe(
    "compact",
  );
  expect(settle(unfolded, 120 + 30 + 24 + 30 - 2).state.hidden.at(-1)).toBe(
    "emoji",
  );
  expect(settle(unfolded, 100).state.hidden.at(-1)).toBe("faces");
});

it("opens skinny and jumps wide in a few reads each way", () => {
  const skinny = settle(unfolded, 100);
  expect(skinny.state.hidden.at(-1)).toBe("faces");
  // Controls are read live, so only the two steps cost a read of their own.
  expect(skinny.reads).toBeLessThanOrEqual(4);
  const wide = settle(skinny.state, 2000);
  expect(wide.state.hidden).toEqual([]);
  expect(wide.reads).toBeLessThanOrEqual(2);
  // Without emoji, More tools appears as the pill compacts. When the
  // toolbar widens, the extra face fits alongside the compact pill.
  const toolbar = bar();
  toolbar.controls.emoji = 0;
  const tight = settle(unfolded, 100, toolbar);
  expect(settle(tight.state, 193, toolbar).state.hidden.at(-1)).toBe("compact");
});

it("brings the last two back together, so the menu leaves with them", () => {
  const folded = settle(unfolded, full - 2).state;
  expect(folded.hidden).toEqual(["cost", "workspace"]);
  expect(settle(folded, full).state.hidden).toEqual([]);
});

it("crosses each edge once in a pixel sweep either way", () => {
  let state = unfolded;
  let flips = 0;
  for (let width = full + 20; width >= 100; width -= 1) {
    const next = settle(state, width).state;
    if (next.hidden.join() !== state.hidden.join()) flips += 1;
    state = next;
  }
  const down = flips;
  for (let width = 100; width <= full + 20; width += 1) {
    const next = settle(state, width).state;
    if (next.hidden.join() !== state.hidden.join()) flips += 1;
    state = next;
  }
  // The pair, seven more controls and two steps: ten edges each way.
  expect(down).toBe(10);
  expect(flips).toBe(20);
});

it("settles without flipping back when a hidden control grew while hidden", () => {
  const toolbar = bar();
  const folded = settle(unfolded, full - 2, toolbar).state;
  expect(folded.hidden).toEqual(["cost", "workspace"]);
  // Today's amount grows while it's in the menu; the remembered width says
  // the full row fits again at this width.
  toolbar.controls.cost = 160;
  const after = settle(folded, full, toolbar);
  // It tries once, reads the real width and goes back, and stays there.
  expect(after.state.hidden).toEqual(["cost", "workspace"]);
  expect(after.seen).toEqual(["", "cost,workspace"]);
  expect(
    solveFold(after.state, slots(toolbar), read(toolbar, after.state, full)),
  ).toBe(after.state);
});

it("settles when the pill's name changes while compacted", () => {
  const toolbar = bar();
  const compacted = settle(unfolded, 252, toolbar).state;
  expect(compacted.hidden.at(-1)).toBe("compact");
  // A longer name: compacting now frees more than it learned.
  toolbar.steps.compact = 90;
  const wider = settle(compacted, 252 + 39, toolbar);
  expect(wider.state.hidden.at(-1)).toBe("compact");
  expect(wider.seen.length).toBeLessThanOrEqual(2);
});

it("doesn't count a control that draws nothing, which stays on the row", () => {
  const toolbar = bar();
  toolbar.controls.cost = 0;
  const { state } = settle(unfolded, full - 82, toolbar);
  // Workspace and model leave as the pair; cost was never a control.
  expect(state.hidden).toEqual(["workspace", "model"]);
});

it("keeps a lone control on the row, with only the steps to take", () => {
  const toolbar: Bar = {
    base: 120,
    controls: { emoji: 30 },
    steps: { compact: 50 },
    more: 30,
  };
  const only: FoldSlot[] = [
    { id: "compact", kind: "step" },
    { id: "emoji", kind: "control" },
  ];
  let state = unfolded;
  for (let reads = 0; reads < 5; reads += 1)
    state = solveFold(state, only, read(toolbar, state, 100));
  expect(state.hidden).toEqual(["compact"]);
});

it("brings controls back at the same width when content that pushed them out goes", () => {
  const toolbar = bar();
  let { state } = settle(unfolded, full, toolbar);
  expect(state.hidden).toEqual([]);
  // People tagged widen the pill, which never folds.
  toolbar.base += 100;
  state = settle(state, full, toolbar).state;
  expect(state.hidden).toEqual(["cost", "workspace", "model"]);
  // Sent: the tags clear, and everything comes back without a resize.
  toolbar.base -= 100;
  const back = settle(state, full, toolbar);
  expect(back.state.hidden).toEqual([]);
  expect(back.seen).toEqual([""]);
});

it("makes room for a control that appears, and gives it back when it goes", () => {
  const toolbar = bar();
  const { model, ...rest } = toolbar.controls;
  toolbar.controls = rest;
  const narrow = full - (model ?? 0);
  let { state } = settle(unfolded, narrow, toolbar);
  expect(state.hidden).toEqual([]);
  toolbar.controls = { ...bar().controls };
  state = settle(state, narrow, toolbar).state;
  expect(state.hidden).toEqual(["cost", "workspace"]);
  toolbar.controls = rest;
  expect(settle(state, narrow, toolbar).state.hidden).toEqual([]);
});

it("brings back a control whose menu row draws nothing, and doesn't count it", () => {
  const toolbar = bar();
  let { state } = settle(unfolded, full - 2, toolbar);
  expect(state.hidden).toEqual(["cost", "workspace"]);
  // Folded, the workspace finds it has nothing to offer in the menu.
  const next = solveFold(state, slots(toolbar), {
    ...read(toolbar, state, full - 2),
    empty: ["workspace"],
  });
  expect(next.hidden).not.toContain("workspace");
  // Back on the row it draws nothing, so it no longer counts toward the pair.
  toolbar.controls.workspace = 0;
  state = settle(next, full - 2, toolbar).state;
  expect(state.hidden).not.toContain("workspace");
  expect(state.hidden.length === 0 || state.hidden.length >= 2).toBe(true);
});

it("wraps only once everything that can fold has and the row still doesn't fit, and clears when it does", () => {
  const toolbar = bar();
  // Everything folded: what never leaves, emoji's room gone, the menu.
  const floor = toolbar.base + toolbar.more;
  for (const available of [full, full - 2, 260, floor + 1, floor])
    expect(settle(unfolded, available, toolbar).state.wraps).toBeUndefined();
  // Tools that can't fold (here, in what never leaves) fill the row.
  toolbar.base += 200;
  const tight = settle(unfolded, floor, toolbar).state;
  expect(tight.wraps).toBe(true);
  expect(tight.hidden).toContain("emoji");
  // Room again: it stops wrapping before anything comes back.
  const roomy = settle(tight, floor + 200, toolbar).state;
  expect(roomy.wraps).toBeUndefined();
  // The tools leave, at the same width: everything comes back, no wrap.
  toolbar.base -= 200;
  const cleared = settle(tight, floor, toolbar).state;
  expect(cleared.wraps).toBeUndefined();
  // Straight past both steps from wide, with only the first one's width
  // learned on the way there and back.
  const people = bar();
  const pill = settle(unfolded, 252, people).state;
  const wide = settle(pill, full, people).state;
  expect(wide.hidden).toEqual([]);
  expect(settle(wide, 100, people).state.wraps).toBe(true);
});

it("keeps a control whose menu row draws nothing but whose button does on the row, without flipping", () => {
  const toolbar = bar();
  toolbar.emptyInMenu = ["workspace"];
  // Short enough that cost and workspace would leave together.
  const { state, reads } = settle(unfolded, full - 2, toolbar);
  expect(reads).toBeLessThan(6);
  expect(state.hidden).not.toContain("workspace");
  // Workspace stays, so the pair is the next two that can fold.
  expect(state.hidden).toEqual(["cost", "model"]);
  // Narrower: it is tried again, and settles the same way.
  const narrower = settle(state, full - 40, toolbar);
  expect(narrower.reads).toBeLessThan(6);
  expect(narrower.state.hidden).not.toContain("workspace");
  // Once its row draws, it can fold again at a new width.
  toolbar.emptyInMenu = [];
  expect(settle(narrower.state, full - 3, toolbar).state.hidden).toEqual([
    "cost",
    "workspace",
  ]);
});

it("settles folded when a control frees more than it reads, and unfolds once there is room", () => {
  const toolbar = { ...bar(), misread: { cost: 9, workspace: 0 } };
  // Folded, the row reads as though everything fits; unfolded, it doesn't.
  for (let short = 2; short <= 100; short += 1) {
    const { state, reads } = settle(unfolded, full - short, toolbar);
    expect(state.hidden.length).toBeGreaterThan(0);
    expect(reads).toBeLessThan(8);
  }
  const folded = settle(unfolded, full - 2, toolbar).state;
  expect(settle(folded, full, toolbar).state.hidden).toEqual([]);
  // Someone tagged leaves: the same width has room again.
  toolbar.base -= 40;
  expect(settle(folded, full - 2, toolbar).state.hidden).toEqual([]);

  // Past a zero-width step (a channel has no lone agent pill to compact), a
  // misread control after it must settle instead of cycling across the step.
  const channel: Bar = {
    ...bar(),
    steps: { compact: 0, faces: 0 },
    misread: { emoji: 2 },
  };
  const edge = channel.base + (channel.controls.emoji ?? 0) + channel.more;
  for (const available of [edge - 2, edge - 1, edge]) {
    const settled = settle(unfolded, available, channel);
    expect(settled.reads).toBeLessThan(8);
  }
  const pastStep = settle(unfolded, edge - 2, channel).state;
  expect(pastStep.hidden).toContain("emoji");
  expect(settle(pastStep, full, channel).state.hidden).toEqual([]);
  channel.base -= 40;
  expect(settle(pastStep, edge - 2, channel).state.hidden).not.toContain(
    "emoji",
  );
});

it("starts over when the text scale changes, so nothing stays hidden with room for it", () => {
  const scaled = (factor: number): Bar => {
    const toolbar = bar();
    const by = (record: Record<string, number>) =>
      Object.fromEntries(
        Object.entries(record).map(([id, width]) => [id, width * factor]),
      );
    return {
      ...toolbar,
      base: toolbar.base * factor,
      controls: by(toolbar.controls),
      steps: by(toolbar.steps),
      more: toolbar.more * factor,
      scale: 16 * factor,
    };
  };
  let { state } = settle(unfolded, full, scaled(1));
  expect(state.hidden).toEqual([]);
  state = settle(state, full, scaled(1.25)).state;
  expect(state.hidden.length).toBeGreaterThan(0);
  // Back to normal text at the same width: everything fits again.
  state = settle(state, full, scaled(1)).state;
  expect(state.hidden).toEqual([]);
});

it("reads a folded control again once what it shows changes, whatever the width", () => {
  for (let available = 80; available <= full; available += 1) {
    const toolbar = bar();
    toolbar.controls.workspace = 160;
    toolbar.shows = { workspace: "Community garden" };
    const before = settle(
      settle(unfolded, available, toolbar).state,
      available,
      toolbar,
    );
    // The same controls, now with the short one, as if it had always been so.
    const after = bar();
    after.shows = { workspace: "" };
    const now = settle(before.state, available, after);
    expect(now.state.hidden).toEqual(
      settle(unfolded, available, after).state.hidden,
    );
    expect(now.reads).toBeLessThan(8);
    // And the other way, where the guess is wrong and it goes back.
    const back = settle(now.state, available, toolbar);
    expect(back.state.hidden).toEqual(before.state.hidden);
  }
});

it("makes room for a tool brought back from the menu, keeping the menu for even one", () => {
  // As the host reads it: a tool in use leaves the slots and joins what
  // never folds.
  const use = (toolbar: Bar, id: string): Bar => {
    const { [id]: width = 0, ...controls } = toolbar.controls;
    return { ...toolbar, base: toolbar.base + width, controls };
  };
  const run = (
    state: FoldState,
    toolbar: Bar,
    width: number,
    kept: boolean,
  ) => {
    let next = state;
    for (let reads = 0; reads < 10; reads += 1) {
      const before = next;
      next = solveFold(next, slots(toolbar), {
        ...read(toolbar, next, width),
        kept,
      });
      if (next === before) return next;
    }
    throw new Error("Never settled");
  };
  const full = bar();
  const folded = run(unfolded, full, 380, false);
  expect(folded.hidden).toEqual(["cost", "workspace", "model", "schedule"]);
  // The model is back, so the next in line leaves for it.
  const using = run(folded, use(full, "model"), 380, true);
  expect(using.hidden).toEqual([
    "cost",
    "workspace",
    "schedule",
    "issues",
    "voice",
  ]);
  expect(run(using, full, 380, false).hidden).toEqual(folded.hidden);

  const two = { ...full, controls: { cost: 80, emoji: 30 }, steps: {} };
  const both = run(unfolded, two, 180, false);
  expect(both.hidden).toEqual(["cost", "emoji"]);
  expect(run(both, use(two, "emoji"), 180, true).hidden).toEqual(["cost"]);
  expect(run(both, use(two, "emoji"), 400, true).hidden).toEqual([]);
  // With the menu there already, one is enough where one makes room.
  expect(run(unfolded, two, 210, true).hidden).toEqual(["cost"]);
});

it("keeps a step's width accurate when a returning control changed width while hidden", () => {
  const toolbar = bar();
  const wide = settle(unfolded, full, toolbar).state;
  const folded = settle(wide, 200, toolbar).state;
  expect(folded.hidden).toContain("compact");
  expect(folded.widths.cost).toBe(80);
  expect(folded.widths.compact).toBe(50);

  // Cost shrinks while folded without changing `shows`; unfolding across
  // `compact` must attribute the delta to `cost`, not `compact`.
  toolbar.controls.cost = 20;
  const reopened = settle(folded, full, toolbar).state;
  expect(reopened.hidden).toEqual([]);
  expect(reopened.widths.cost).toBe(20);
  expect(reopened.widths.compact).toBe(50);

  const narrowed = settle(reopened, 220, toolbar).state;
  const fresh = settle(unfolded, 220, toolbar).state;
  expect(narrowed.hidden).toEqual(fresh.hidden);
  expect(narrowed.hidden).toHaveLength(9);
});
