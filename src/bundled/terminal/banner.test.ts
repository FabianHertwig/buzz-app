import { describe, expect, it } from "vitest";
import { buildTerminalBanner } from "./banner";

describe("compact terminal wordmark", () => {
  it("does not allocate a field for a zero-sized host", () => {
    expect(buildTerminalBanner(0, 0)).toBeNull();
  });
  it("bounds the decorative grid in very large windows", () => {
    expect(buildTerminalBanner(8000, 8000)?.cells.length).toBeLessThanOrEqual(
      160 * 80,
    );
  });
});
