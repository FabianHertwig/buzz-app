// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { keepMessy, runTidyShow, tidyShow } from "./tidy-show";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

function card(key: string, trims: number, keep = () => {}) {
  const rows = document.createElement("div");
  document.body.append(rows);
  cleanups.push(tidyShow.register(key, rows, trims, keep));
  return rows;
}

it("asks only while some card would trim", () => {
  expect(tidyShow.pending()).toBe(false);
  card("scope/work", 3);
  expect(tidyShow.pending()).toBe(true);
});

it("holds cards full through the answer, then releases them all", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  card("scope/work", 3);
  card("scope/home", 9);
  let heldAtAnswer: boolean[] = [];
  await runTidyShow(() => {
    heldAtAnswer = ["scope/work", "scope/home"].map(tidyShow.held);
  });
  expect(heldAtAnswer).toEqual([true, true]);
  expect(tidyShow.held("scope/work")).toBe(false);
  expect(tidyShow.held("scope/home")).toBe(false);
});

it("still releases every card when the show fails partway", async () => {
  vi.stubGlobal("matchMedia", () => {
    throw new Error("no media queries");
  });
  card("scope/work", 3);
  await expect(runTidyShow(() => {})).rejects.toThrow();
  expect(tidyShow.held("scope/work")).toBe(false);
});

it("trims a collapsed workspace without gliding to it", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  const collapsed = document.createElement("div");
  collapsed.hidden = true;
  document.body.append(collapsed);
  const rows = card("scope/work", 3);
  collapsed.append(rows);
  const scroll = vi.fn();
  rows.scrollIntoView = scroll;
  await runTidyShow(() => {});
  expect(scroll).not.toHaveBeenCalled();
  expect(rows.hasAttribute("data-card-showcase")).toBe(false);
  expect(tidyShow.held("scope/work")).toBe(false);
});

it("keeps every card that would trim on Stay messy, then answers", () => {
  const order: string[] = [];
  card("scope/work", 3, () => order.push("work"));
  card("scope/home", 9, () => order.push("home"));
  keepMessy(() => order.push("answered"));
  expect(order).toEqual(["work", "home", "answered"]);
});
