import { describe, expect, it } from "vitest";
import { quoteWord, splitCommand } from "./command-line";

describe("splitCommand", () => {
  it("splits on whitespace", () => {
    expect(splitCommand("  uv run /a/.venv/bin/jambot ")).toEqual([
      "uv",
      "run",
      "/a/.venv/bin/jambot",
    ]);
  });
  it("keeps quoted words whole", () => {
    expect(splitCommand(`'/My Tools/x' "a \\"b\\" \\\\c" d'e f'`)).toEqual([
      "/My Tools/x",
      'a "b" \\c',
      "de f",
    ]);
  });
  it("keeps backslashes outside quotes", () => {
    expect(splitCommand("C:\\Users\\alice\\jambot.exe x\\")).toEqual([
      "C:\\Users\\alice\\jambot.exe",
      "x\\",
    ]);
  });
  it("refuses an unclosed quote", () => {
    expect(splitCommand(`uv "run`)).toBeUndefined();
    expect(splitCommand(`uv 'run`)).toBeUndefined();
  });
});

describe("quoteWord", () => {
  it.each([
    "jambot",
    "uv run /a/jambot",
    "/Users/o'reilly/My Tools/jambot",
    'a"b\\',
    "C:\\Program Files\\x.exe",
    "",
  ])("round-trips %j", (word) => {
    expect(splitCommand(quoteWord(word))).toEqual([word]);
  });
});
