import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";
import { drawsButton, type InstalledButton } from "./useInstalledTools";

/** Something a toolbar can fold, in the order it leaves: a control that moves
 * into the menu, or a step that redraws something on the row more compactly,
 * which has no width to read until it has been taken. */
export type FoldSlot = Readonly<{ id: string; kind: "control" | "step" }>;

/** What a toolbar has learned: what it hides, the width each slot frees, its
 * menu button's width, and what the last change should read as, for a step
 * whose width it learns from that read. */
export type FoldState = Readonly<{
  hidden: readonly string[];
  widths: Readonly<Record<string, number>>;
  more?: number | undefined;
  expect?:
    | Readonly<{
        id: string;
        natural: number;
        taken: boolean;
        /** Controls that came back with it, with the width assumed for each. */
        guessed: Readonly<Record<string, number>>;
      }>
    | undefined;
  /** Folds already visited during this settle, at this width, so a wrong guess
   * settles instead of cycling, and what the row held at the first read after
   * it: once that changes, the guess is open again. */
  trail?:
    | Readonly<{
        available: number;
        seen: readonly (readonly string[])[];
        holds?: string | undefined;
      }>
    | undefined;
  /** Everything that can fold has, and the row still doesn't fit, as when
   * tools that can't fold fill it: it wraps rather than push Send out. */
  wraps?: true | undefined;
  /** Controls whose menu row drew nothing while their button draws: they
   * stay on the row until the width or what can fold changes, rather than
   * fold and come back on every read. */
  stuck?: Readonly<{ at: string; ids: readonly string[] }> | undefined;
  /** What each control in the menu showed when its row there was last read,
   * for one whose row says. */
  shows?: Readonly<Record<string, string>> | undefined;
  /** The text scale the widths were learned at. */
  scale?: number | undefined;
}>;

export const unfolded: FoldState = { hidden: [], widths: {} };

/** One read of the row: its natural width as it shows now, the width it has,
 * what each control it shows frees (0 for one that draws nothing) and its
 * menu button's width, while that shows. */
export type FoldRead = Readonly<{
  natural: number;
  available: number;
  live: Readonly<Record<string, number>>;
  more?: number | undefined;
  /** Controls in the menu whose row there draws nothing. */
  empty?: readonly string[] | undefined;
  /** What a control in the menu would show on the row, for one whose width
   * there follows it: a change makes the width it left with wrong. */
  shows?: Readonly<Record<string, string>> | undefined;
  /** The row's text scale, such as its font size: every width learned at
   * another scale is wrong. */
  scale?: number | undefined;
  /** A tool from the menu is in use on the row, so the menu keeps even one. */
  kept?: boolean | undefined;
}>;

const same = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((id, index) => id === b[index]);

/**
 * What a toolbar should hide, given `slots` in the order they leave.
 *
 * It hides as few as fit, always from the front of `slots`: the first two
 * controls that draw something leave together, so the menu never holds just
 * one, and each control or step after that leaves on its own. A control that
 * draws nothing on the row doesn't count. One whose menu row draws nothing
 * comes back to the row and stays there, counted as part of it, until the
 * width or the slots change. The menu button's width counts once anything
 * has left. A new text scale starts over, unfolded.
 *
 * Controls on the row are read live; one in the menu frees what it did when it
 * last showed, or nothing once what it shows has changed, so it comes back to
 * be read as soon as the rest fits. A step's width is learned from the read after it is taken. A
 * guess that turns out wrong settles at the next read, and never flips back
 * at the same width, so the answer is stable within a few reads, all before
 * a frame paints. Sub-pixel widths round, so a pixel of slack.
 */
export function solveFold(
  state: FoldState,
  slots: readonly FoldSlot[],
  read: FoldRead,
): FoldState {
  const { natural, available } = read;
  // A new text scale: start over unfolded, so the next read measures
  // everything as it now draws.
  if (
    read.scale !== undefined &&
    state.scale !== undefined &&
    read.scale !== state.scale
  )
    return { ...unfolded, scale: read.scale };
  const scale = read.scale ?? state.scale;
  const widths: Record<string, number> = { ...state.widths, ...read.live };
  if (state.expect) {
    const { id, taken, guessed } = state.expect;
    const expected = Object.entries(guessed).reduce(
      (sum, [control, assumed]) => sum + (read.live[control] ?? 0) - assumed,
      // On the first fold the menu can appear with the step. Its width
      // was unknown then, so don't charge it against what the step freed.
      state.expect.natural +
        (taken && state.more === undefined ? (read.more ?? 0) : 0),
    );
    widths[id] = Math.max(0, taken ? expected - natural : natural - expected);
  }
  const more = read.more ?? state.more;
  const hidden = new Set(state.hidden);
  const shows: Record<string, string> = {};
  let changedShows = false;
  for (const [id, now] of Object.entries(read.shows ?? {})) {
    if (!hidden.has(id)) continue;
    const before = state.shows?.[id];
    if (before !== undefined && before !== now) delete widths[id];
    changedShows ||= before !== now;
    shows[id] = now;
  }
  const at = `${available}|${slots.map((slot) => slot.id).join(",")}`;
  const stuck = new Set([
    ...(state.stuck?.at === at ? state.stuck.ids : []),
    ...(read.empty ?? []).filter((id) => hidden.has(id)),
  ]);
  const counts = (slot: FoldSlot) =>
    slot.kind === "step" ||
    (!stuck.has(slot.id) &&
      (widths[slot.id] ?? (hidden.has(slot.id) ? 1 : 0)) > 0);
  // The menu's button takes the first control's place, so two leave together,
  // unless it is there already for a tool in use.
  const first = read.kept ? 1 : 2;
  const groups: (readonly string[])[] = [];
  const pair: string[] = [];
  const waiting: string[] = [];
  const kinds = new Map(slots.map((slot) => [slot.id, slot.kind]));
  for (const slot of slots) {
    if (!counts(slot)) continue;
    if (pair.length === first) groups.push([slot.id]);
    else if (slot.kind === "step") waiting.push(slot.id);
    else if (pair.push(slot.id) === first) {
      groups.push(pair);
      for (const id of waiting) groups.push([id]);
    }
  }
  // Too few controls: they stay, and only the steps can be taken.
  const folds = pair.length === first;
  if (!folds) for (const id of waiting) groups.push([id]);
  const menu = folds ? (more ?? 0) : 0;
  const freed = (group: readonly string[]) =>
    group.reduce((sum, id) => sum + (widths[id] ?? 0), 0);
  // A control in the menu can lack one only while it's hidden, which the row
  // as it reads already leaves out.
  const known = (group: readonly string[]) =>
    group.every(
      (id) =>
        widths[id] !== undefined ||
        (kinds.get(id) === "control" && hidden.has(id)),
    );
  let current = 0;
  while (
    current < groups.length &&
    groups[current]?.every((id) => hidden.has(id))
  )
    current += 1;
  const menuAt = (count: number) => (count > 0 && folds ? menu : 0);
  // Everything unfolded, from what is hidden now: a tool back from the menu,
  // or on its way there again, leaves others hidden out of order.
  let full = natural - (read.more ?? menuAt(current));
  for (const slot of slots)
    if (hidden.has(slot.id)) full += widths[slot.id] ?? 0;
  const cost = (count: number) => {
    let width = full + menuAt(count);
    for (let index = 0; index < count; index += 1)
      width -= freed(groups[index] ?? []);
    return width;
  };
  let target = 0;
  while (target < groups.length && cost(target) > available + 1) {
    const group = groups[target] ?? [];
    target += 1;
    // A step not yet taken has no width to go by: take it and learn.
    if (!known(group)) break;
  }
  // What the row holds: the part that never folds (what it reads less the
  // controls and menu button it shows, plus the steps it has taken) and
  // each control by what it draws now. Moving between folds leaves this
  // alone; content coming or going (people tagged or cleared, a control
  // shown or gone) changes it.
  let content = natural - (read.more ?? 0);
  for (const slot of slots) {
    const width = widths[slot.id] ?? 0;
    if (slot.kind === "control" && !hidden.has(slot.id)) content -= width;
    if (slot.kind === "step" && hidden.has(slot.id)) content += width;
  }
  const holds = `${read.kept ? 1 : 0}|${Math.round(content)}|${slots
    .filter((slot) => slot.kind === "control")
    .map((slot) => `${slot.id}:${Math.round(widths[slot.id] ?? 0)}`)
    .join(",")}`;
  const trail = state.trail;
  const candidate = groups.slice(0, target).flat();
  // Back to a fold already tried at this width and with the same content: a
  // guess was wrong, so keep the deeper fold rather than cycle.
  const back =
    trail?.available === available &&
    (trail.holds ?? holds) === holds &&
    target !== current &&
    trail.seen.some((prior) => same(candidate, prior));
  if (back) target = Math.max(target, current);
  const next = back ? groups.slice(0, target).flat() : candidate;
  // A change across one step relearns that step's width from the next read; one
  // across more, the width not known yet, which only one of them can lack.
  const between = groups.slice(
    Math.min(target, current),
    Math.max(target, current),
  );
  const crossed = between.filter(
    (group) => kinds.get(group[0] ?? "") === "step",
  );
  const step = (
    crossed.length === 1 ? crossed[0] : crossed.find((group) => !known(group))
  )?.[0];
  const taken = target > current;
  const expect =
    step === undefined
      ? undefined
      : {
          id: step,
          natural: cost(target) + (taken ? 1 : -1) * (widths[step] ?? 0),
          taken,
          guessed: taken
            ? {}
            : Object.fromEntries(
                between
                  .flat()
                  .filter((id) => kinds.get(id) === "control")
                  .map((id) => [id, widths[id] ?? 0]),
              ),
        };
  const changed = !same(next, state.hidden);
  // Only once every slot has folded and each width is known; the row is
  // read on one line each time, so it clears as soon as that fits again.
  const wraps =
    target === groups.length &&
    groups.every(known) &&
    cost(target) > available + 1;
  // What the row holds is compared only between reads of the same fold, so a
  // width read wrong can't make two folds look like different content.
  const settling = trail !== undefined && trail.holds === undefined;
  const learned =
    !!state.expect ||
    settling ||
    changedShows ||
    more !== state.more ||
    Object.keys(read.live).some((id) => state.widths[id] !== read.live[id]);
  const stuckIds = [...stuck];
  const sameStuck =
    stuckIds.length === 0
      ? !state.stuck
      : state.stuck?.at === at && same(stuckIds, state.stuck.ids);
  if (
    !changed &&
    !learned &&
    !expect &&
    wraps === !!state.wraps &&
    sameStuck &&
    scale === state.scale
  )
    return state;
  const continuing =
    trail?.available === available &&
    (trail.holds === undefined || trail.holds === holds);
  const seen = continuing
    ? trail.seen.some((prior) => same(state.hidden, prior))
      ? trail.seen
      : [...trail.seen, state.hidden]
    : [state.hidden];
  return {
    hidden: changed ? next : state.hidden,
    widths,
    more,
    expect,
    trail: changed
      ? { available, seen }
      : settling
        ? { ...trail, holds }
        : trail,
    ...(wraps && { wraps }),
    ...(stuckIds.length && {
      stuck: sameStuck && state.stuck ? state.stuck : { at, ids: stuckIds },
    }),
    ...(Object.keys(shows).length && { shows }),
    ...(scale !== undefined && { scale }),
  };
}

const pixels = (value: string) => Number.parseFloat(value) || 0;

/** How much a running transform, such as an opening sheet's, scales the row.
 * WebKit advances it between reads, so rects are divided by it: the same
 * control must read the same width each time, or the fold never settles. */
function rowScale(row: HTMLElement) {
  const scale = row.getBoundingClientRect().width / row.offsetWidth;
  return scale > 0 && Number.isFinite(scale) ? scale : 1;
}

/** Drops what dividing by the scale leaves past a hundredth of a pixel. */
const hundredths = (width: number) => Math.round(width * 100) / 100;

/** The width a slot's controls take on the row, with the gap they leave. A
 * slot is a `display: contents` box, so the boxes it lays out are read, with
 * their margins. A box a pixel or less each way, as content only a screen
 * reader gets is, draws nothing, so it doesn't count; a divider does. */
function slotWidth(slot: Element, scale: number) {
  let left = Number.POSITIVE_INFINITY;
  let right = Number.NEGATIVE_INFINITY;
  const visit = (parent: Element) => {
    for (const child of parent.children) {
      const style = getComputedStyle(child);
      if (style.display === "contents") {
        visit(child);
        continue;
      }
      const rect = child.getBoundingClientRect();
      if (!rect.width || !rect.height) continue;
      // Rounded, as the scale is off by a hair when the row's width is
      // fractional.
      if (
        Math.round(rect.width / scale) <= 1 &&
        Math.round(rect.height / scale) <= 1
      )
        continue;
      left = Math.min(left, rect.left / scale - pixels(style.marginLeft));
      right = Math.max(right, rect.right / scale + pixels(style.marginRight));
    }
  };
  visit(slot);
  return withGap(slot, right > left ? hundredths(right - left) : 0);
}

/** A width on the row with the gap its flex parent leaves beside it. */
function withGap(element: Element, width: number) {
  if (!width) return 0;
  let parent = element.parentElement;
  while (parent && getComputedStyle(parent).display === "contents")
    parent = parent.parentElement;
  return width + (parent ? pixels(getComputedStyle(parent).columnGap) : 0);
}

/**
 * What a toolbar hides to keep its controls on one row of its own width:
 * none while everything fits, then the fewest of `slots`, in their order, that
 * make it fit, and back as room returns. Each control's part of the row is
 * marked `data-fold-slot` with its id; the menu button, `data-tool-menu`.
 *
 * The row's natural width is read with `data-measuring` set for the length of
 * one synchronous layout, so CSS can lay every group out on one line; nothing
 * paints in that state. A change renders and reads again before the frame
 * paints, so a pane that opens skinny, or a big jump either way, settles
 * before anything shows. Content changes (an agent tagged, a model control
 * shown) count, because the visible part is measured live.
 *
 * The fold holds while `hold` is true, a control in the row has its popup
 * open (`aria-expanded="true"`) or an element in the row asks with
 * `data-fold-hold`, as open formatting does, so folding never closes a picker,
 * menu or mode someone is using; it settles once that ends. What `data-fold-out`
 * marks doesn't hold it: that is an installed plugin's tool in use, which is
 * not among `slots`, so the rest make room for it (`kept`; see
 * `useInstalledTools`).
 *
 * A control whose width on the row follows what it shows says so on its menu
 * row, as `data-fold-shows`; when that changes, its last width is forgotten.
 *
 * When the control holding focus leaves with a change, `refocus` is told what
 * is hidden, so focus lands somewhere instead of on the page.
 */
export function useToolbarFold(
  row: RefObject<HTMLElement | null>,
  slots: readonly FoldSlot[],
  hold: boolean,
  refocus: (hidden: ReadonlySet<string>) => void,
  menu?: HTMLElement | null,
  kept = false,
  installedButtons?: ReadonlyMap<string, readonly InstalledButton[]>,
): Readonly<{ hidden: ReadonlySet<string>; wraps: boolean }> {
  const [fold, setFold] = useState(unfolded);
  const key = slots.map((slot) => `${slot.kind}:${slot.id}`).join("\n");
  const state = useRef({
    fold,
    hold,
    slots,
    menu,
    kept,
    held: false,
    hadFocus: false,
  });
  state.current.fold = fold;
  state.current.menu = menu;
  state.current.kept = kept;
  state.current.hold = hold;
  state.current.slots = slots;
  const measure = useRef<(observed: boolean) => void>(() => {});
  // Observers run outside React, so they flush before the frame paints; a
  // layout effect's update already renders before paint.
  measure.current = (observed) => {
    const element = row.current;
    const current = state.current;
    if (!element || element.hidden) return;
    const released = current.held;
    current.held =
      current.hold ||
      [
        ...element.querySelectorAll('[aria-expanded="true"], [data-fold-hold]'),
      ].some((open) => !open.closest("[data-fold-out]"));
    if (current.held) return;
    const available = element.clientWidth;
    if (!available) return;
    const before = current.fold;
    const hidden = new Set(before.hidden);
    element.setAttribute("data-measuring", "");
    const natural = element.scrollWidth;
    const scale = rowScale(element);
    const found = new Map<string, number>();
    // Installed tools with no button to press from the menu: not foldable.
    const inert = new Set<string>();
    for (const slot of element.querySelectorAll("[data-fold-slot]")) {
      const id = slot.getAttribute("data-fold-slot");
      if (id && slot.hasAttribute("data-installed-tool") && !drawsButton(slot))
        inert.add(id);
      else if (id) found.set(id, (found.get(id) ?? 0) + slotWidth(slot, scale));
    }
    const button = element.querySelector<HTMLElement>(
      "[data-tool-menu]:not([hidden])",
    );
    const more = button
      ? withGap(
          button,
          hundredths(button.getBoundingClientRect().width / scale),
        )
      : 0;
    element.removeAttribute("data-measuring");
    // A control on the row that isn't drawn frees nothing.
    const live: Record<string, number> = {};
    for (const slot of current.slots)
      if (slot.kind === "control" && !hidden.has(slot.id))
        live[slot.id] = found.get(slot.id) ?? 0;
    // A control in the menu whose row there draws nothing, or says what the
    // control shows. A parked installed tool whose button stopped drawing
    // comes back through `empty` so it stays on the row if unparking restores
    // it instead of folding and unfolding forever.
    const empty: string[] = [];
    for (const id of inert) {
      if (hidden.has(id)) empty.push(id);
      else live[id] = 0;
    }
    const shows: Record<string, string> = {};
    for (const row of current.menu?.querySelectorAll("[data-fold-row]") ?? []) {
      const id = row.getAttribute("data-fold-row");
      if (id && hidden.has(id) && !row.querySelector('[role^="menuitem"]'))
        empty.push(id);
      const says = row
        .querySelector("[data-fold-shows]")
        ?.getAttribute("data-fold-shows");
      if (id && says != null) shows[id] = says;
    }
    // Installed tools stay mounted. The buttons they draw can change
    // while folded, even with the menu closed.
    for (const [id, actions] of installedButtons ?? [])
      if (hidden.has(id) && actions.length)
        shows[id] = JSON.stringify(actions.map((action) => action.name));
    const next = solveFold(before, current.slots, {
      natural,
      available,
      live,
      ...(more ? { more } : {}),
      ...(empty.length ? { empty } : {}),
      shows,
      kept: current.kept,
      scale: Number.parseFloat(getComputedStyle(element).fontSize) || 1,
    });
    if (next === before) return;
    current.fold = next;
    if (!same(next.hidden, before.hidden)) {
      const active = document.activeElement;
      // A popup that held the fold may still own focus in its portal,
      // or WebKit may already have blurred its input. If its trigger
      // leaves on release, recover only after the popup's own return.
      current.hadFocus ||=
        element.contains(active) ||
        !!current.menu?.contains(active) ||
        (released && !active?.closest('[aria-modal="true"]'));
    }
    if (observed) flushSync(() => setFold(next));
    else setFold(next);
  };
  const refocusLatest = useRef(refocus);
  refocusLatest.current = refocus;
  // The same array while what's hidden stays the same.
  const hidden = useMemo(() => new Set(fold.hidden), [fold.hidden]);
  // Each change reads again once it has rendered, still before paint, as do
  // a released hold and a change in what can fold. The installed tools
  // already watch their buttons' visibility. Read when that list changes
  // instead of measuring every style change in an animation.
  // biome-ignore lint/correctness/useExhaustiveDependencies: these re-read.
  useLayoutEffect(
    () => measure.current(false),
    [fold, hold, key, installedButtons],
  );
  useLayoutEffect(() => {
    const current = state.current;
    if (!current.hadFocus) return;
    // A closing popup hands focus back to its trigger after this commit, and
    // that trigger may be what left, so look once the frame settles. Another
    // pass before then cancels this look and takes it over, so only a look
    // that runs clears the flag.
    const frame = requestAnimationFrame(() => {
      current.hadFocus = false;
      const active = document.activeElement;
      // Chromium can still report the button a dialog just focused for
      // one frame after this toolbar folded it away and made it inert.
      if (
        !active ||
        active === document.body ||
        row.current?.contains(active.closest("[data-fold-parked]"))
      )
        refocusLatest.current(hidden);
    });
    return () => cancelAnimationFrame(frame);
  }, [hidden, row]);
  useLayoutEffect(() => {
    const element = row.current;
    if (!element) return;
    const check = () => measure.current(true);
    // Where ResizeObserver is missing, as in jsdom, the fold still reads on
    // renders and mutations.
    const resize =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(check);
    resize?.observe(element);
    // A plugin control can change size without the composer re-rendering,
    // and a popup closing releases a hold.
    const mutations = new MutationObserver(check);
    mutations.observe(element, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["aria-expanded", "data-fold-hold", "hidden"],
    });
    return () => {
      resize?.disconnect();
      mutations.disconnect();
    };
  }, [row]);
  // A menu row can stop drawing (a tool that finds it has nothing to offer)
  // or say it shows something else,
  // or draw nothing already when the menu mounts after the row has read.
  useLayoutEffect(() => {
    if (!menu) return;
    const rows = new MutationObserver(() => measure.current(true));
    rows.observe(menu, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["data-fold-shows"],
    });
    measure.current(false);
    return () => rows.disconnect();
  }, [menu]);
  return { hidden, wraps: !!fold.wraps };
}
