import type { IndexRange, LayoutItem, UnitEstimateKind } from "./types";

type HeightEntry = {
  id: string;
  index: number;
  height: number;
  measured: boolean;
  kind?: UnitEstimateKind | undefined;
};

const MIN_CALIBRATED_PX = 36;
const MAX_CALIBRATED_PX = 480;

function sanitizeEstimate(value: number): number {
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * Layer 1 geometry for the thread reply list.
 * Tracks per-unit measured heights (invalidated only when list width changes)
 * alongside structural estimates, with lazy Float64Array prefix sums and
 * binary-search range queries.
 */
export class ThreadGeometry {
  private entries = new Map<string, HeightEntry>();
  private order: HeightEntry[] = [];
  private offsets = new Float64Array(1);
  private dirtyFrom = 0;
  private calibrated: Partial<Record<UnitEstimateKind, number>> = {};
  private calibrationFrozen = false;
  width = 0;

  update(width: number, items: readonly LayoutItem[]): void {
    const keepMeasured = width > 0 && width === this.width;
    if (!keepMeasured) {
      this.calibrated = {};
      this.calibrationFrozen = false;
    }
    const entries = new Map<string, HeightEntry>();
    const order: HeightEntry[] = new Array(items.length);

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item) continue;
      const { id, kind } = item;
      const old = keepMeasured ? this.entries.get(id) : undefined;
      const measured = old?.measured === true;
      const unmeasuredEstimate =
        (kind !== undefined ? this.calibrated[kind] : undefined) ??
        sanitizeEstimate(item.estimate);
      const height = measured ? old.height : unmeasuredEstimate;
      const prev = this.order[i];
      if (prev?.id !== id || prev.height !== height) {
        this.dirtyFrom = Math.min(this.dirtyFrom, i);
      }
      const entry: HeightEntry = { id, index: i, height, measured, kind };
      entries.set(id, entry);
      order[i] = entry;
    }

    if (items.length + 1 > this.offsets.length) {
      const next = new Float64Array(
        Math.max(items.length + 1, this.offsets.length * 2),
      );
      next.set(this.offsets);
      this.offsets = next;
    }

    this.entries = entries;
    this.order = order;
    this.dirtyFrom = Math.min(this.dirtyFrom, items.length);
    this.width = width;
  }

  /**
   * Calibrates each structural estimate kind from currently measured units at
   * this width (clamped to [36, 480]) while calibration is unfrozen, so long
   * threads with tall or short messages establish an accurate scrollbar extent
   * on initial open without jittering during later scrolling.
   */
  calibrateUnmeasured(): boolean {
    if (this.calibrationFrozen || this.width <= 0) return false;
    const sums: Partial<Record<UnitEstimateKind, number>> = {};
    const counts: Partial<Record<UnitEstimateKind, number>> = {};
    for (const entry of this.order) {
      if (!entry.measured || !entry.kind || entry.height <= 0) continue;
      sums[entry.kind] = (sums[entry.kind] ?? 0) + entry.height;
      counts[entry.kind] = (counts[entry.kind] ?? 0) + 1;
    }

    let changed = false;
    for (const kind of [
      "collapsedRun",
      "singleMessage",
      "expandedUnit",
    ] as const) {
      const count = counts[kind];
      const sum = sums[kind];
      if (!count || sum === undefined) continue;
      const mean = Math.max(
        MIN_CALIBRATED_PX,
        Math.min(MAX_CALIBRATED_PX, sum / count),
      );
      if (this.calibrated[kind] !== mean) {
        this.calibrated[kind] = mean;
        changed = true;
      }
    }

    if (!changed) return false;
    for (let i = 0; i < this.order.length; i++) {
      const entry = this.order[i];
      if (!entry || entry.measured || !entry.kind) continue;
      const next = this.calibrated[entry.kind];
      if (next !== undefined && entry.height !== next) {
        entry.height = next;
        this.dirtyFrom = Math.min(this.dirtyFrom, i);
      }
    }
    return true;
  }

  /** Freezes structural calibration once at least one unit has been calibrated. */
  freezeCalibration(): void {
    if (Object.keys(this.calibrated).length > 0) {
      this.calibrationFrozen = true;
    }
  }

  measure(id: string, height: number): boolean {
    const entry = this.entries.get(id);
    if (!entry || height < 0 || !Number.isFinite(height)) return false;
    entry.measured = true;
    if (height === entry.height) return false;
    entry.height = height;
    this.dirtyFrom = Math.min(this.dirtyFrom, entry.index);
    return true;
  }

  get count(): number {
    return this.order.length;
  }

  get total(): number {
    this.ensure();
    return this.offsets[this.order.length] ?? 0;
  }

  key(index: number): string | undefined {
    return this.order[index]?.id;
  }

  indexOf(id: string): number | undefined {
    return this.entries.get(id)?.index;
  }

  start(index: number): number {
    this.ensure();
    if (index <= 0) return 0;
    if (index >= this.order.length) return this.offsets[this.order.length] ?? 0;
    return this.offsets[index] ?? 0;
  }

  size(index: number): number {
    return this.order[index]?.height ?? 0;
  }

  isMeasured(id: string): boolean {
    return this.entries.get(id)?.measured ?? false;
  }

  getRangeForOffsets(startPx: number, endPx: number): IndexRange {
    this.ensure();
    const count = this.order.length;
    const search = (past: (i: number) => boolean) => {
      let lo = 0;
      let hi = count;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (past(mid)) hi = mid;
        else lo = mid + 1;
      }
      return lo;
    };
    const start = search((i) => (this.offsets[i + 1] ?? 0) > startPx);
    const end =
      endPx > startPx ? search((i) => (this.offsets[i] ?? 0) >= endPx) : start;
    return { start, end: Math.max(start, end) };
  }

  private ensure(): void {
    if (this.dirtyFrom >= this.order.length) return;
    let sum = this.offsets[this.dirtyFrom] ?? 0;
    for (let i = this.dirtyFrom; i < this.order.length; i++) {
      sum += this.order[i]?.height ?? 0;
      this.offsets[i + 1] = sum;
    }
    this.dirtyFrom = this.order.length;
  }
}

/**
 * Returns the deduplicated mounted unit indices for `range` union `heldIndices`,
 * strictly sorted ascending so mounted `<ol>` children always stay in display order.
 */
export function computeMountedIndices(
  range: IndexRange,
  heldIndices: Iterable<number>,
): number[] {
  const indices = new Set<number>(heldIndices);
  for (let i = range.start; i < range.end; i++) indices.add(i);
  return [...indices].sort((a, b) => a - b);
}

/**
 * Finds the nearest preceding and following keyboard-selectable display-unit
 * indices around `index`, skipping non-selectable units (such as collapsed runs).
 */
export function findAdjacentSelectableIndices(
  items: readonly LayoutItem[],
  index: number,
): number[] {
  const adjacent: number[] = [];
  for (let i = index - 1; i >= 0; i--) {
    if (items[i]?.selectable !== false) {
      adjacent.push(i);
      break;
    }
  }
  for (let i = index + 1; i < items.length; i++) {
    if (items[i]?.selectable !== false) {
      adjacent.push(i);
      break;
    }
  }
  return adjacent;
}

/**
 * Finds the first keyboard-selectable display-unit index in `items`, skipping
 * leading non-selectable units (such as collapsed runs).
 */
export function findFirstSelectableIndex(
  items: readonly LayoutItem[],
): number | undefined {
  for (let i = 0; i < items.length; i++) {
    if (items[i]?.selectable !== false) return i;
  }
  return undefined;
}
