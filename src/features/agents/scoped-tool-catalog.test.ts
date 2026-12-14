import { expect, it, vi } from "vitest";
import { scopedToolCatalog } from "./scoped-tool-catalog";

it("reads only the thread bound by its harness and refuses rebinding", async () => {
  const read = vi.fn(async (id: string) => ({ thread: id }));
  const a = scopedToolCatalog(read),
    b = scopedToolCatalog(read);
  expect(await a.snapshot()).toBeUndefined();
  a.bind("one");
  b.bind("two");
  expect(await a.snapshot()).toEqual({ thread: "one" });
  expect(await b.snapshot()).toEqual({ thread: "two" });
  expect(() => a.bind("two")).toThrow();
  a.close();
  expect(await a.snapshot()).toBeUndefined();
  expect(await b.snapshot()).toEqual({ thread: "two" });
});

it("discards an in-flight snapshot if the thread closes", async () => {
  let complete!: (x: string) => void;
  const read = () =>
    new Promise<string>((r) => {
      complete = r;
    });
  const binding = scopedToolCatalog(read);
  binding.bind("one");
  const result = binding.snapshot();
  binding.close();
  complete("stale");
  expect(await result).toBeUndefined();
  expect(() => binding.bind("two")).toThrow();
});
