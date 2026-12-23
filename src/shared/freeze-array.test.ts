import { isDeepStrictEqual } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { freezeArray, isStableArray, publishStable } from "./freeze-array";

afterEach(() => vi.unstubAllEnvs());

it.each([freezeArray, publishStable])(
  "freezes in development builds so a mutation of a shared array fails (%o)",
  (publish) => {
    vi.stubEnv("DEV", true);
    const items = publish([1, 2]);
    expect(() => (items as number[]).push(3)).toThrow(TypeError);
    expect(isStableArray(items)).toBe(true);
  },
);

it("leaves the array unfrozen in production builds, stable only when published for a cache", () => {
  vi.stubEnv("DEV", false);
  const plain = [1, 2];
  expect(freezeArray(plain)).toBe(plain);
  expect(Object.isFrozen(plain)).toBe(false);
  expect(Object.getOwnPropertySymbols(plain)).toEqual([]);
  expect(isStableArray(plain)).toBe(false);
  const items = [1, 2];
  expect(publishStable(items)).toBe(items);
  expect(Object.isFrozen(items)).toBe(false);
  expect(isStableArray(items)).toBe(true);
  expect(isStableArray([1, 2])).toBe(false);
});

it("keeps the production tag out of copies, inheritance and equality", () => {
  vi.stubEnv("DEV", false);
  const tagged = publishStable([1, 2]);
  expect(isStableArray(Object.assign([], tagged))).toBe(false);
  expect(isStableArray([...tagged])).toBe(false);
  expect(isStableArray(structuredClone(tagged))).toBe(false);
  expect(isStableArray(Object.create(tagged))).toBe(false);
  expect(tagged).toEqual([1, 2]);
  expect(isDeepStrictEqual(tagged, [1, 2])).toBe(true);
  expect(Object.keys(tagged)).toEqual(["0", "1"]);
  expect(JSON.stringify(tagged)).toBe("[1,2]");
  const [tag] = Object.getOwnPropertySymbols(tagged);
  expect(tag && Object.getOwnPropertyDescriptor(tagged, tag)).toMatchObject({
    enumerable: false,
    writable: false,
    configurable: false,
  });
});

it("accepts frozen and non-extensible input in production builds", () => {
  vi.stubEnv("DEV", false);
  const frozen = Object.freeze([1, 2]);
  expect(publishStable(frozen)).toBe(frozen);
  expect(isStableArray(frozen)).toBe(true);
  const sealed = Object.preventExtensions([1, 2]);
  expect(publishStable(sealed)).toBe(sealed);
  expect(isStableArray(sealed)).toBe(false);
  const items = publishStable([1]);
  expect(publishStable(items)).toBe(items);
});
