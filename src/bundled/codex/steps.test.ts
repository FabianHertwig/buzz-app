import { describe, expect, it } from "vitest";

import { chatgptWorkspace, windowBytes } from "./steps";

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const page = (s: string) => new TextEncoder().encode(s);

describe("chatgptWorkspace", () => {
  it("names the workspace of a ChatGPT sign-in", () => {
    const auth = { auth_mode: "chatgpt", tokens: { account_id: "ws_1-A" } };
    expect(chatgptWorkspace(JSON.stringify(auth, null, 2))).toBe("ws_1-A");
  });
  it("names none for an API key, a bad id or bad JSON", () => {
    expect(
      chatgptWorkspace('{"auth_mode":"apikey","tokens":{"account_id":"a"}}'),
    ).toBeUndefined();
    expect(
      chatgptWorkspace('{"auth_mode":"chatgpt","tokens":{"account_id":"a b"}}'),
    ).toBeUndefined();
    expect(
      chatgptWorkspace('{"auth_mode":"chatgpt","tokens":{}}'),
    ).toBeUndefined();
    expect(chatgptWorkspace("{")).toBeUndefined();
  });
});

describe("windowBytes", () => {
  it("copies count bytes", () => {
    expect(text(windowBytes(page("abc\ndef\n"), 5).bytes)).toBe("abc\nd");
  });
  it("drops and reports the first record when aligning", () => {
    expect(windowBytes(page("bc\ndef\n"), 7, { align: true })).toEqual({
      skipped: 3,
      bytes: page("def\n"),
    });
  });
  it("caps the skip at the window", () => {
    expect(windowBytes(page("abcdef"), 4, { align: true })).toEqual({
      skipped: 4,
      bytes: page(""),
    });
  });
  it("reads through the line holding the last byte", () => {
    expect(
      text(windowBytes(page("ab\ncdef\ngh"), 4, { throughLine: true }).bytes),
    ).toBe("ab\ncdef\n");
    expect(
      text(windowBytes(page("ab\ncd"), 4, { throughLine: true }).bytes),
    ).toBe("ab\ncd");
  });
});
