import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { MOTION_PRESETS } from "./motion";

/** `tokens.css` as text; see the note in registry.test.ts on why not `?raw`. */
const TOKENS = readFileSync(
  new URL("../styles/tokens.css", import.meta.url),
  "utf8",
);
const REDUCED = TOKENS.slice(
  TOKENS.indexOf("@media (prefers-reduced-motion: reduce)"),
);

function declared(css: string, variable: string) {
  return new RegExp(`^\\s*${variable}:\\s*([^;]+);`, "m").exec(css)?.[1];
}

/** Follows `var(--x)` references to their declared values. */
function resolve(value: string): string {
  return value.replace(/var\((--[\w-]+)\)/g, (_, name: string) => {
    const inner = declared(TOKENS, name);
    if (!inner) throw new Error(`${name} is not declared`);
    return resolve(inner);
  });
}

const normalize = (value: string) => value.replace(/\s+/g, "");

/**
 * CSS and Motion code read the same presets from two places, so the stylesheet
 * must say exactly what the list says, or a CSS transition and a Motion
 * animation meant to move together will drift apart.
 */
describe("motion presets", () => {
  it("actually read the stylesheet", () => {
    expect(TOKENS.length).toBeGreaterThan(1000);
    expect(REDUCED.length).toBeGreaterThan(0);
  });

  for (const [name, preset] of Object.entries(MOTION_PRESETS)) {
    it(`${name} matches its CSS variable`, () => {
      const value = declared(TOKENS, preset.variable);
      expect(value, `${preset.variable} is not declared`).toBeDefined();
      const { duration, ease } = preset.transition;
      expect(normalize(resolve(value ?? ""))).toBe(
        normalize(`${duration * 1000}ms cubic-bezier(${ease.join(", ")})`),
      );
    });

    it(`${name} is instant with reduced motion`, () => {
      expect(declared(REDUCED, preset.variable)).toBe("0s linear");
    });
  }
});
