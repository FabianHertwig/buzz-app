import { expect, it } from "vitest";
import { byteSize, listByteSize } from "./budget";

it("sizes a list exactly as byteSize does, including after it changes", () => {
  const items = [
    { id: "a", content: "plain", tags: [["h", "channel"]] },
    { id: "b", content: 'quote " and \\ slash', tags: [] },
    { id: "c", content: "héllo 🐝 \n", tags: [["e", "a"]] },
  ];
  for (const count of [0, 1, 2, 3, 2, 3])
    expect(listByteSize(items.slice(0, count))).toBe(
      byteSize(items.slice(0, count)),
    );
  expect(listByteSize([...items].reverse())).toBe(
    byteSize([...items].reverse()),
  );
});

it("matches TextEncoder UTF-8 byte length across ASCII, multibyte, emoji, and lone surrogates", () => {
  const encoder = new TextEncoder();
  const samples = [
    "",
    "ascii-only event payload",
    "café naïve résumé — 2-byte UTF-8",
    "日本語と中文 — 3-byte BMP",
    "🐝🚀👨‍👩‍👧‍👦 — 4-byte surrogate pairs",
    "lone high \ud800 and lone low \udc00 surrogates",
    { id: "x", content: "mix café 日本 🐝 \ud800", tags: [["p", "abc"]] },
  ];
  for (const sample of samples) {
    expect(byteSize(sample)).toBe(
      encoder.encode(JSON.stringify(sample)).byteLength,
    );
  }
});
