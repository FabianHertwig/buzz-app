import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";
import {
  computeMountedIndices,
  findAdjacentSelectableIndices,
  findFirstSelectableIndex,
  ThreadGeometry,
} from "./geometry";
import { STRUCTURAL_ESTIMATES, type LayoutItem } from "./types";

const item = (
  id: string,
  estimate: number = STRUCTURAL_ESTIMATES.singleMessage,
): LayoutItem => ({ id, estimate });

describe("ThreadGeometry", () => {
  it("matches a linear prefix and range oracle across mixed mutations and subpixel measurements", () => {
    let seed = 90219;
    const next = (limit: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return Math.floor((seed / 2 ** 32) * limit);
    };

    const layout = new ThreadGeometry();
    const rows = Array.from({ length: 40 }, (_, i) => item(String(i), 30.5));
    const removed: string[] = [];
    const measured = new Map<string, number>();
    let serial = rows.length;

    layout.update(520, rows);

    for (let step = 0; step < 500; step++) {
      const index = next(rows.length);
      switch (step % 7) {
        case 0:
          // Top prepend (older page).
          rows.unshift(item(String(serial++), 36));
          break;
        case 1:
          // Mid-list insertion (branch / run split).
          rows.splice(index, 0, item(String(serial++), 180));
          break;
        case 2: {
          // Deletion / dissolution.
          const [gone] = rows.splice(index, 1);
          assert.ok(gone);
          removed.push(gone.id);
          measured.delete(gone.id);
          break;
        }
        case 3: {
          // Reinsertion of a previously removed id starts unmeasured again.
          const key = removed.pop();
          if (key) rows.splice(index, 0, item(key, 64));
          break;
        }
        case 4:
          // Reordering / bottom append.
          if (step % 14 === 4) {
            rows.push(item(String(serial++), 64));
          } else {
            rows.splice(next(rows.length), 0, ...rows.splice(index, 1));
          }
          break;
        default: {
          const row = rows[index];
          assert.ok(row);
          const height =
            step % 7 === 5
              ? next(15000) / 64
              : (measured.get(row.id) ?? row.estimate) + 0.125;
          measured.set(row.id, height);
          layout.measure(row.id, height);
        }
      }

      layout.update(520, rows);

      let total = 0;
      const boxes = rows.map((row) => {
        const start = total;
        const size = measured.get(row.id) ?? row.estimate;
        total += size;
        return { start, end: total, size };
      });

      expect(layout.count).toBe(rows.length);
      expect(layout.total).toBeCloseTo(total, 9);

      const probe = Math.min(index, boxes.length - 1);
      const box = boxes[probe];
      assert.ok(box);
      const rowAtProbe = rows[probe];
      assert.ok(rowAtProbe);
      expect(layout.key(probe)).toBe(rowAtProbe.id);
      expect(layout.indexOf(rowAtProbe.id)).toBe(probe);
      expect(layout.start(probe)).toBeCloseTo(box.start, 9);
      expect(layout.size(probe)).toBe(box.size);
      expect(layout.isMeasured(rowAtProbe.id)).toBe(
        measured.has(rowAtProbe.id),
      );

      const boundary = box.start;
      for (const [lo, hi] of [
        [boundary - 0.01, boundary],
        [boundary, boundary + 1],
        [-50, 0],
        [total, total + 1],
        [boundary, boundary],
        [next(Math.max(1, Math.floor(total + 100))) - 50, total / 2],
      ] as const) {
        const expected = boxes.flatMap((b, i) =>
          hi > lo && b.start < hi && b.end > lo ? [i] : [],
        );
        expect(
          computeMountedIndices(layout.getRangeForOffsets(lo, hi), []),
        ).toEqual(expected);
      }
    }
  });

  it("keeps measured heights at the same positive width and resets to estimates on width change", () => {
    const layout = new ThreadGeometry();
    const initial = [item("a", 64), item("b", 36)];
    layout.update(500, initial);
    expect(layout.isMeasured("a")).toBe(false);
    expect(layout.total).toBe(100);

    expect(layout.measure("a", 120)).toBe(true);
    expect(layout.measure("a", 120)).toBe(false);
    expect(layout.isMeasured("a")).toBe(true);
    expect(layout.total).toBe(156);

    // Same positive width preserves measured "a" even if its estimate changes,
    // while unmeasured "b" adopts its updated structural estimate.
    layout.update(500, [item("a", 180), item("b", 180)]);
    expect(layout.isMeasured("a")).toBe(true);
    expect(layout.size(0)).toBe(120);
    expect(layout.isMeasured("b")).toBe(false);
    expect(layout.size(1)).toBe(180);
    expect(layout.total).toBe(300);

    // Width change invalidates all measurements back to structural estimates.
    layout.update(420, [item("a", 180), item("b", 64)]);
    expect(layout.isMeasured("a")).toBe(false);
    expect(layout.size(0)).toBe(180);
    expect(layout.size(1)).toBe(64);
    expect(layout.total).toBe(244);

    // Zero width never carries forward measurements.
    layout.measure("a", 95);
    layout.update(0, [item("a", 64)]);
    expect(layout.isMeasured("a")).toBe(false);
    expect(layout.size(0)).toBe(64);
  });

  it("ignores non-finite or negative heights and accepts zero-height measurements", () => {
    const layout = new ThreadGeometry();
    layout.update(480, [item("a", 64)]);

    expect(layout.measure("a", -5)).toBe(false);
    expect(layout.measure("a", Number.NaN)).toBe(false);
    expect(layout.measure("a", Number.POSITIVE_INFINITY)).toBe(false);
    expect(layout.measure("missing", 40)).toBe(false);
    expect(layout.isMeasured("a")).toBe(false);
    expect(layout.size(0)).toBe(64);

    expect(layout.measure("a", 0)).toBe(true);
    expect(layout.isMeasured("a")).toBe(true);
    expect(layout.size(0)).toBe(0);
    expect(layout.total).toBe(0);
  });

  it("deduplicates and strictly sorts mounted indices ascending", () => {
    expect(
      computeMountedIndices({ start: 10, end: 13 }, new Set([25, 2, 11, 2, 0])),
    ).toEqual([0, 2, 10, 11, 12, 25]);
    expect(
      computeMountedIndices({ start: 5, end: 5 }, new Set([3, 1])),
    ).toEqual([1, 3]);
  });

  it("calibrates unmeasured structural kinds from measured rows, freezes cleanly, and resets on width change", () => {
    const layout = new ThreadGeometry();
    const rows: LayoutItem[] = [
      { id: "m1", estimate: 64, kind: "singleMessage" },
      { id: "m2", estimate: 64, kind: "singleMessage" },
      { id: "m3", estimate: 64, kind: "singleMessage" },
      { id: "r1", estimate: 36, kind: "collapsedRun" },
    ];
    layout.update(520, rows);
    layout.measure("m1", 240);
    layout.measure("m2", 300);

    expect(layout.calibrateUnmeasured()).toBe(true);
    // Unmeasured singleMessage adopts mean(240, 300) = 270; collapsedRun stays 36.
    expect(layout.size(2)).toBe(270);
    expect(layout.size(3)).toBe(36);

    // Freezing locks the calibrated value for future prepended unmeasured rows.
    layout.freezeCalibration();
    layout.measure("m3", 50);
    expect(layout.calibrateUnmeasured()).toBe(false);
    layout.update(520, [
      { id: "older", estimate: 64, kind: "singleMessage" },
      ...rows,
    ]);
    expect(layout.size(0)).toBe(270);

    // Width change clears calibration back to structural defaults.
    layout.update(400, rows);
    expect(layout.size(0)).toBe(64);
    expect(layout.size(2)).toBe(64);
  });

  it("picks ±1 adjacent and leading selectable units while skipping collapsed runs", () => {
    const items: LayoutItem[] = [
      { id: "r0", estimate: 36, kind: "collapsedRun", selectable: false },
      { id: "m1", estimate: 64, kind: "singleMessage" },
      { id: "r2", estimate: 36, kind: "collapsedRun", selectable: false },
      { id: "r3", estimate: 36, kind: "collapsedRun", selectable: false },
      { id: "m4", estimate: 64, kind: "singleMessage", selectable: true },
      { id: "r5", estimate: 36, kind: "collapsedRun", selectable: false },
      { id: "m6", estimate: 64, kind: "singleMessage" },
      { id: "r7", estimate: 36, kind: "collapsedRun", selectable: false },
    ];

    expect(findFirstSelectableIndex(items)).toBe(1);
    expect(findAdjacentSelectableIndices(items, 1)).toEqual([4]);
    expect(findAdjacentSelectableIndices(items, 4)).toEqual([1, 6]);
    expect(findAdjacentSelectableIndices(items, 6)).toEqual([4]);
    expect(
      findFirstSelectableIndex([
        { id: "r0", estimate: 36, selectable: false },
        { id: "r1", estimate: 36, selectable: false },
      ]),
    ).toBeUndefined();
  });
});
