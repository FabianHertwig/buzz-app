import { expect, it } from "vitest";
import {
  arrangeSearch,
  defaultSearchLayout,
  forgetSearch,
  parseSearchLayout,
  resetSearchLayout,
  saveSearch,
} from "./layout";

it("reads a saved layout from any build: keeps choices, drops the unknown and adds new views", () => {
  expect(parseSearchLayout(null)).toEqual(defaultSearchLayout);
  expect(parseSearchLayout("junk")).toEqual(defaultSearchLayout);
  const read = parseSearchLayout({
    // Written before Archived existed, by a build with a view gone since.
    order: ["unread", "gone", "recent", "chats", "dms", "channels", "s1"],
    tabs: ["unread", "gone", "s1"],
    overview: ["unread"],
    saved: [{ id: "s1", label: "roadmap", query: "roadmap" }, { id: 4 }],
    browse: { message: true, preview: "yes" },
    tuned: { unread: { sort: "name", rows: 7 }, gone: { rows: 2 } },
  });
  expect(read.order).toEqual([
    "unread",
    "recent",
    "chats",
    "dms",
    "channels",
    "s1",
    "archived",
  ]);
  expect(read.tabs).toEqual(["unread", "s1", "archived"]);
  expect(read.overview).toEqual(["unread", "archived"]);
  expect(read.saved).toEqual([
    { id: "s1", label: "roadmap", query: "roadmap" },
  ]);
  expect(read.browse).toEqual({ ...defaultSearchLayout.browse, message: true });
  expect(read.tuned).toEqual({ unread: { sort: "name" } });
  expect(parseSearchLayout(JSON.parse(JSON.stringify(read)))).toEqual(read);
});

it("reorders the views shown without moving hidden ones, and keeps saved searches through a reset", () => {
  const saved = saveSearch(defaultSearchLayout, {
    id: "s1",
    label: "roadmap",
    query: "roadmap",
  });
  const hidden = { ...saved, tabs: ["recent", "dms", "s1"] };
  const moved = arrangeSearch(hidden, ["s1", "recent", "dms"]);
  expect(moved.order).toEqual([
    "s1",
    "unread",
    "channels",
    "recent",
    "chats",
    "archived",
    "dms",
  ]);
  const reset = resetSearchLayout(moved);
  expect(reset.saved).toEqual(saved.saved);
  expect(reset.order.at(-1)).toBe("s1");
  expect(forgetSearch(reset, "s1")).toEqual(defaultSearchLayout);
});
