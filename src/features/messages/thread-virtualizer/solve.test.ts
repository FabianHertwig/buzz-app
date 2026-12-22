import { describe, expect, it } from "vitest";
import {
  nearShiftEdge,
  SHIFT_EDGE_MARGIN,
  solveScrollTransition,
  type ScrollTransitionInput,
} from "./solve";

const baseInput = (
  overrides: Partial<ScrollTransitionInput> = {},
): ScrollTransitionInput => ({
  mode: "reading",
  physicalReadback: 1000,
  legalMax: 4000,
  extentChange: 0,
  scrollShift: 0,
  origin: 100,
  total: 4500,
  activeInput: false,
  deferCorrection: true,
  followGap: 0,
  desiredLandmark: 1000,
  ...overrides,
});

describe("solveScrollTransition", () => {
  it("snaps to bottom in following mode when bottom moves past followGap + 1, and stays put when parked 1–79px up", () => {
    expect(
      solveScrollTransition(
        baseInput({
          mode: "following",
          followGap: 0,
          physicalReadback: 3800,
          legalMax: 4200,
          scrollShift: 150,
          desiredLandmark: 3800,
        }),
      ),
    ).toEqual({
      mode: "following",
      shift: 0,
      target: 4350,
      snapped: true,
    });

    // Parked 50px above bottom with no growth: stay in following at desiredLandmark.
    expect(
      solveScrollTransition(
        baseInput({
          mode: "following",
          followGap: 50,
          physicalReadback: 3750,
          legalMax: 3800,
          scrollShift: 0,
          desiredLandmark: 3750,
        }),
      ),
    ).toEqual({
      mode: "following",
      shift: 0,
      target: 3750,
      snapped: false,
    });

    // Cumulative slow growth stays still below +1px and snaps once it passes +1px.
    expect(
      solveScrollTransition(
        baseInput({
          mode: "following",
          followGap: 0,
          physicalReadback: 3800,
          legalMax: 3800.8,
          desiredLandmark: 3800,
        }),
      ),
    ).toEqual({
      mode: "following",
      shift: 0,
      target: 3800,
      snapped: false,
    });
    expect(
      solveScrollTransition(
        baseInput({
          mode: "following",
          followGap: 0,
          physicalReadback: 3800,
          legalMax: 3801.2,
          desiredLandmark: 3800,
        }),
      ),
    ).toEqual({
      mode: "following",
      shift: 0,
      target: 3801.2,
      snapped: true,
    });
  });

  it("holds a following reader's place on growth above them (including rounding noise and mid-load scrollShift)", () => {
    // Older page prepends +4000px above a following reader parked 40px up, with 0.6px rounding noise:
    // legalMax - desiredLandmark = 40.6 <= followGap + 1 (41), so hold desiredLandmark and stay following.
    expect(
      solveScrollTransition(
        baseInput({
          mode: "following",
          followGap: 40,
          physicalReadback: 0,
          legalMax: 4040,
          origin: 0,
          total: 4640,
          desiredLandmark: 3999.4,
        }),
      ),
    ).toEqual({
      mode: "following",
      shift: 0,
      target: 3999.4,
      snapped: false,
    });

    // Mid-gesture prepend above a following reader defers into scrollShift without jumping to bottom.
    expect(
      solveScrollTransition(
        baseInput({
          mode: "following",
          activeInput: true,
          followGap: 40,
          physicalReadback: 200,
          legalMax: 4240,
          origin: 0,
          total: 4840,
          desiredLandmark: 4200,
        }),
      ),
    ).toEqual({
      mode: "following",
      shift: 4000,
      target: 200,
      snapped: false,
    });

    // Once input settles, flush pending scrollShift to the held offset rather than snapping to legalMax.
    expect(
      solveScrollTransition(
        baseInput({
          mode: "following",
          activeInput: false,
          followGap: 40,
          physicalReadback: 200,
          legalMax: 240,
          scrollShift: 4000,
          origin: 0,
          total: 4840,
          desiredLandmark: 200,
        }),
      ),
    ).toEqual({
      mode: "following",
      shift: 0,
      target: 4200,
      snapped: false,
    });
  });

  it("never lets a shrink near the bottom flip reading mode into following", () => {
    expect(
      solveScrollTransition(
        baseInput({
          mode: "reading",
          physicalReadback: 3500,
          legalMax: 3500,
          extentChange: -400,
          desiredLandmark: 3500,
        }),
      ),
    ).toEqual({
      mode: "reading",
      shift: 0,
      target: 3500,
      snapped: false,
    });

    // Even during active input when shrinking clamps naturalTarget past naturalMax.
    expect(
      solveScrollTransition(
        baseInput({
          mode: "reading",
          activeInput: true,
          physicalReadback: 3450,
          legalMax: 3500,
          extentChange: -200,
          desiredLandmark: 3450,
        }),
      ),
    ).toEqual({
      mode: "reading",
      shift: 0,
      target: 3450,
      snapped: false,
    });
  });

  it("defers reading corrections into scrollShift during active input and solves negative deltas in natural coordinates", () => {
    // Upstream prepend of +500px during active fling: hold physicalReadback, absorb +500 into shift.
    expect(
      solveScrollTransition(
        baseInput({
          mode: "reading",
          activeInput: true,
          physicalReadback: 1200,
          legalMax: 4500,
          desiredLandmark: 1700,
        }),
      ),
    ).toEqual({
      mode: "reading",
      shift: 500,
      target: 1200,
      snapped: false,
    });

    // Negative measurement delta under a positive deferred shift stays valid in natural coordinates.
    expect(
      solveScrollTransition(
        baseInput({
          mode: "reading",
          activeInput: true,
          physicalReadback: 400,
          legalMax: 6500,
          extentChange: -600,
          scrollShift: 2500,
          origin: 200,
          total: 10000,
          desiredLandmark: -200,
        }),
      ),
    ).toEqual({
      mode: "reading",
      shift: 1900,
      target: 400,
      snapped: false,
    });

    // When naturalTarget < 0, flush shift immediately.
    expect(
      solveScrollTransition(
        baseInput({
          mode: "reading",
          activeInput: true,
          physicalReadback: 400,
          legalMax: 6500,
          extentChange: -600,
          scrollShift: 100,
          origin: 200,
          total: 10000,
          desiredLandmark: -150,
        }),
      ),
    ).toEqual({
      mode: "reading",
      shift: 0,
      target: -50,
      snapped: false,
    });
  });

  it("flushes scrollShift when input settles, deferral is disabled, or approaching the 96px shift edge", () => {
    // Settled input flushes shift back into scrollTop.
    expect(
      solveScrollTransition(
        baseInput({
          mode: "reading",
          activeInput: false,
          physicalReadback: 1000,
          scrollShift: 300,
          desiredLandmark: 1000,
        }),
      ),
    ).toEqual({
      mode: "reading",
      shift: 0,
      target: 1300,
      snapped: false,
    });

    // deferCorrection === false (e.g. active wheel glide) does not defer and flushes existing shift.
    expect(
      solveScrollTransition(
        baseInput({
          mode: "reading",
          activeInput: true,
          deferCorrection: false,
          physicalReadback: 1000,
          scrollShift: 0,
          desiredLandmark: 1250,
        }),
      ),
    ).toEqual({
      mode: "reading",
      shift: 0,
      target: 1250,
      snapped: false,
    });

    // Within 96px of top edge (origin=100, top=196 => top - origin === 96): flushes shift.
    expect(nearShiftEdge(200, 100 + SHIFT_EDGE_MARGIN, 100, 2000)).toBe(true);
    expect(nearShiftEdge(200, 100 + SHIFT_EDGE_MARGIN + 1, 100, 2000)).toBe(
      false,
    );
    expect(
      solveScrollTransition(
        baseInput({
          mode: "reading",
          activeInput: true,
          physicalReadback: 196,
          origin: 100,
          scrollShift: 200,
          desiredLandmark: 196,
        }),
      ),
    ).toEqual({
      mode: "reading",
      shift: 0,
      target: 396,
      snapped: false,
    });

    // Total shrinking below active positive shift also triggers edge flush.
    expect(nearShiftEdge(500, 2000, 100, 500)).toBe(true);
  });

  it("protects the unread boundary against tail growth and only promotes to following when settled", () => {
    // Subpixel cover rounding: tail growth that would push unread line above cover drops following -> reading.
    expect(
      solveScrollTransition(
        baseInput({
          mode: "following",
          physicalReadback: 80,
          legalMax: 300,
          origin: 0,
          total: 600,
          desiredLandmark: 80,
          unread: {
            top: 59.75,
            cover: 60,
            measuredToEnd: true,
            tailGrew: true,
            viewport: 500,
          },
        }),
      ),
    ).toEqual({
      mode: "reading",
      shift: 0,
      target: 80,
      snapped: false,
    });

    // When all unread replies are measured and fit to the bottom, promote reading -> following.
    expect(
      solveScrollTransition(
        baseInput({
          mode: "reading",
          physicalReadback: 300,
          legalMax: 300,
          desiredLandmark: 300,
          unread: {
            top: 60,
            cover: 60,
            measuredToEnd: true,
            tailGrew: false,
            viewport: 500,
          },
        }),
      ).mode,
    ).toBe("following");

    // Never promote when activeInput is active.
    expect(
      solveScrollTransition(
        baseInput({
          mode: "reading",
          physicalReadback: 300,
          legalMax: 300,
          desiredLandmark: 300,
          unread: {
            top: 60,
            cover: 60,
            measuredToEnd: true,
            tailGrew: false,
            viewport: 500,
          },
          activeInput: true,
        }),
      ).mode,
    ).toBe("reading");
  });
});
