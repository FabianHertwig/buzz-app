import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

const rule = resolve(import.meta.dirname, "freeze-array.grit");
const biome = createRequire(import.meta.url).resolve(
  "@biomejs/biome/bin/biome",
);

function flaggedLines(source: string): number[] {
  const dir = mkdtempSync(join(tmpdir(), "freeze-array-lint-"));
  try {
    writeFileSync(
      join(dir, "biome.json"),
      JSON.stringify({
        linter: { rules: { recommended: false } },
        plugins: [rule],
      }),
    );
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src/probe.ts"), source);
    let output: string;
    try {
      output = execFileSync(
        process.execPath,
        [biome, "lint", "--reporter=json", "--max-diagnostics=none", "src"],
        { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
    } catch (error) {
      const { status, stdout } = error as {
        status?: number | null;
        stdout?: string;
      };
      if (typeof status !== "number" || !stdout) throw error;
      output = stdout;
    }
    return diagnosticLines(output);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function diagnosticLines(output: string): number[] {
  const report = JSON.parse(output) as {
    diagnostics: { category: string; location: { start: { line: number } } }[];
  };
  return report.diagnostics
    .filter((d) => d.category === "plugin")
    .map((d) => d.location.start.line);
}

it("flags a freeze inside any kind of function and not at module scope", () => {
  const lines = [
    "export const top = Object.freeze([1]);",
    "export const mapped = Object.freeze([1].map((x) => x));",
    "export function plain(a: number) { return Object.freeze([a]); }",
    "export function typed(a: number): readonly number[] { return Object.freeze([a]); }",
    "export const arrow = (a: number): readonly number[] => Object.freeze([a]);",
    "export function generic<T>(a: T) { return Object.freeze([a]); }",
    "export function* generator() { yield Object.freeze([1]); }",
    "export const object = {",
    "  get value() { return Object.freeze([1]); },",
    "  method(): readonly number[] { return Object.freeze([1]); },",
    "};",
    "export class Holder {",
    "  items = Object.freeze([1]);",
    "  static shared = Object.freeze([2]);",
    "  get value(): readonly number[] { return Object.freeze([1]); }",
    "  constructor() { Object.freeze([1]); }",
    "}",
  ];
  expect(flaggedLines(lines.join("\n"))).toEqual(
    [3, 4, 5, 6, 7, 9, 10, 13, 15, 16].sort((a, b) => a - b),
  );
});

it("honors a suppression comment on a freeze that must stay frozen", () => {
  const lines = [
    "export function suppressed(a: number) {",
    "  // biome-ignore lint/plugin: stays frozen in production",
    "  return Object.freeze([a]);",
    "}",
    "export function flagged(a: number) { return Object.freeze([a]); }",
  ];
  expect(flaggedLines(lines.join("\n"))).toEqual([5]);
});
