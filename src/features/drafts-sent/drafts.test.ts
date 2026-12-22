// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  attachmentDraft,
  attachmentDraftCount,
} from "../../features/messages/attachment-draft";
import { viewRevision, writeView } from "../../shared/view-state";
import { clearDraft, readDrafts, rereadDraft, useDrafts } from "./drafts";

const viewer = "a".repeat(64);
const root = "b".repeat(64);
const scout = "5".repeat(64);
const scope = `https://demo.invalid:${viewer}`;
const session = { scope };
const saved = (key: string, value: unknown, partition = scope) =>
  localStorage.setItem(
    `buzz-view.v1:${JSON.stringify([partition, key])}`,
    JSON.stringify(value),
  );
const NOW = Date.UTC(2026, 10, 4, 18, 0, 0) / 1000;
afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

it("reads actual scoped drafts without touching any original records", () => {
  saved(`draft:team:thread:${root}`, {
    text: "Unfinished reply",
    recipients: [],
  });
  saved("draft:solo", "Solo prose");
  saved("draft:dm", { text: "", gifs: ["![gif](https://x.test/a.gif)"] });
  saved("draft:empty", { text: " \n" });
  saved("draft:foreign", "Private elsewhere", "other");
  saved("not-a-draft", "Ignored");
  const before = Object.fromEntries(
    Object.keys(localStorage).map((key) => [key, localStorage.getItem(key)]),
  );
  const result = readDrafts(session, NOW);
  expect(
    result.entries
      .map(({ signature: _, ...entry }) => entry)
      .sort((a, b) => a.id.localeCompare(b.id)),
  ).toEqual([
    {
      id: "draft:dm",
      channelId: "dm",
      text: "Attached chat or GIF",
      placeholder: true,
      createdAt: NOW,
    },
    { id: "draft:solo", channelId: "solo", text: "Solo prose", createdAt: NOW },
    {
      id: `draft:team:thread:${root}`,
      channelId: "team",
      threadRootId: root,
      text: "Unfinished reply",
      createdAt: NOW,
    },
  ]);
  expect(result.unavailable).toBe(false);
  // Only the plugin's own change record was added; every draft is untouched.
  for (const [key, value] of Object.entries(before))
    expect(localStorage.getItem(key)).toBe(value);
  expect(localStorage.length).toBe(Object.keys(before).length + 1);
});

it("lists new direct messages' drafts by recipients, with no channel yet", () => {
  const other = "c".repeat(64);
  // An earlier build's single draft, and one kept under its recipients.
  saved("direct-message:new-draft", "To Scout");
  saved("direct-message:recipients", [{ pubkey: scout, name: "Scout" }]);
  saved(`direct-message:draft:${scout}.${other}`, "To both");
  expect(
    readDrafts(session, NOW)
      .entries.map(({ id, channelId, recipients, text }) => ({
        id,
        channelId,
        recipients,
        text,
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  ).toEqual([
    {
      id: `direct-message:draft:${scout}.${other}`,
      channelId: "",
      recipients: [scout, other],
      text: "To both",
    },
    {
      id: "direct-message:new-draft",
      channelId: "",
      recipients: [scout],
      text: "To Scout",
    },
  ]);
  // Once the page names whom its draft is for, the draft kept under no
  // recipient is to nobody yet, whoever To holds.
  saved("direct-message:draft-for", [{ pubkey: scout, name: "Scout" }]);
  expect(
    readDrafts(session, NOW).entries.find(
      ({ id }) => id === "direct-message:new-draft",
    ),
  ).toMatchObject({ channelId: "", recipients: [], text: "To Scout" });
});

it("lists a draft written before anyone is chosen, and one to a channel", () => {
  saved("direct-message:new-draft", "Write first");
  saved("direct-message:channel-draft:general", "To the channel");
  expect(
    readDrafts(session, NOW)
      .entries.map(({ id, channelId, recipients, channelDraft, text }) => ({
        id,
        channelId,
        recipients,
        channelDraft,
        text,
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  ).toEqual([
    {
      id: "direct-message:channel-draft:general",
      channelId: "general",
      recipients: undefined,
      channelDraft: true,
      text: "To the channel",
    },
    {
      id: "direct-message:new-draft",
      channelId: "",
      recipients: [],
      channelDraft: undefined,
      text: "Write first",
    },
  ]);
  // Nothing written is nothing listed.
  saved("direct-message:new-draft", "");
  expect(readDrafts(session, NOW).entries.map(({ id }) => id)).toEqual([
    "direct-message:channel-draft:general",
  ]);
});

it("leaves out legacy follow-up seeds that hold only selected recipients", () => {
  const scoutTag = { pubkey: scout, name: "Scout", start: 0, end: 6 };
  saved("draft:seed", { text: "@Scout ", recipients: [scoutTag] });
  // A typed draft carries the editor snapshot, so it stays.
  saved("draft:typed", {
    text: "@Scout ",
    recipients: [scoutTag],
    document: {
      version: 1,
      content: {
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "@Scout " }] },
        ],
      },
    },
  });
  saved("draft:prose", {
    text: "@Scout can you look?",
    recipients: [scoutTag],
  });
  saved("draft:gif", {
    text: "@Scout ",
    recipients: [scoutTag],
    gifs: ["![gif](https://x.test/a.gif)"],
  });
  // A tag that doesn't match its text isn't a recipient: the text is prose.
  saved("draft:unmatched", { text: "@Sam ", recipients: [scoutTag] });
  expect(
    readDrafts(session, NOW)
      .entries.map((entry) => entry.id)
      .sort(),
  ).toEqual(["draft:gif", "draft:prose", "draft:typed", "draft:unmatched"]);
});

it("bounds drafts and reports unreadable records", () => {
  for (let i = 0; i < 505; i++) saved(`draft:c${i}`, "draft");
  const bounded = readDrafts(session, NOW);
  expect(bounded.entries).toHaveLength(500);
  expect(bounded.limited).toBe(true);
  localStorage.clear();
  // jsdom's storage quota is smaller than the host's 8 MiB per-draft bound.
  const bigKey = `buzz-view.v1:${JSON.stringify([scope, "draft:big"])}`;
  localStorage.setItem(bigKey, '""');
  const getItem = Storage.prototype.getItem;
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (
    this: Storage,
    key: string,
  ) {
    return key === bigKey
      ? JSON.stringify("x".repeat(8 * 1024 * 1024))
      : getItem.call(this, key);
  });
  expect(readDrafts(session, NOW).unavailable).toBe(true);
});

it("remembers when drafts change, without storing their text", () => {
  saved("draft:team", "Older draft");
  expect(
    readDrafts(session, NOW).entries.map((e) => [e.id, e.createdAt]),
  ).toEqual([["draft:team", NOW]]);
  saved("draft:dm", "Brand new");
  expect(
    readDrafts(session, NOW + 60).entries.map((e) => [e.id, e.createdAt]),
  ).toEqual([
    ["draft:dm", NOW + 60],
    ["draft:team", NOW],
  ]);
  saved("draft:team", "Older draft, edited");
  expect(readDrafts(session, NOW + 120).entries[0]).toMatchObject({
    id: "draft:team",
    createdAt: NOW + 120,
  });
  const activity = Object.keys(localStorage).filter((key) =>
    key.startsWith("buzz-drafts-sent-activity.v1:"),
  );
  expect(activity).toHaveLength(1);
  expect(localStorage.getItem(activity[0] ?? "")).not.toContain("Older draft");
  // A cleared draft leaves the record; the rest keep their times.
  localStorage.removeItem(
    `buzz-view.v1:${JSON.stringify([scope, "draft:dm"])}`,
  );
  expect(
    readDrafts(session, NOW + 999).entries.map((e) => e.createdAt),
  ).toEqual([NOW + 120]);
  expect(localStorage.getItem(activity[0] ?? "")).not.toContain("draft:dm");
});

it("re-reads one edited draft exactly as a full read would", () => {
  saved("draft:team", "Older draft");
  saved("draft:dm", { text: "Second" });
  const before = readDrafts(session, NOW);
  saved("draft:team", "Older draft, edited");
  const next = rereadDraft(session, before, "draft:team", NOW + 60);
  const activity = Object.fromEntries(Object.entries(localStorage));
  expect(next).toEqual(readDrafts(session, NOW + 60));
  expect(Object.fromEntries(Object.entries(localStorage))).toEqual(activity);
  // Changes that can add, drop or hide a draft need the full read.
  saved("draft:team", " ");
  expect(rereadDraft(session, before, "draft:team", NOW)).toBeUndefined();
  saved("draft:new", "New");
  expect(rereadDraft(session, before, "draft:new", NOW)).toBeUndefined();
  expect(
    rereadDraft(session, { ...before, limited: true }, "draft:dm", NOW),
  ).toBeUndefined();
  localStorage.setItem(
    `buzz-view.v1:${JSON.stringify([scope, "draft:dm"])}`,
    "{not json",
  );
  expect(rereadDraft(session, before, "draft:dm", NOW)).toBeUndefined();
  // A full read re-stamps rows whose times the record lost; so must this.
  saved("draft:dm", { text: "Second" });
  saved("draft:team", "Older draft");
  const fresh = readDrafts(session, NOW);
  localStorage.removeItem(`buzz-drafts-sent-activity.v1:${scope}`);
  saved("draft:team", "Older draft, again");
  expect(rereadDraft(session, fresh, "draft:team", NOW + 60)).toBeUndefined();
  // ...and prunes records of drafts it no longer lists.
  const stamped = readDrafts(session, NOW);
  const record = `buzz-drafts-sent-activity.v1:${scope}`;
  localStorage.setItem(
    record,
    JSON.stringify({
      ...JSON.parse(localStorage.getItem(record) ?? "{}"),
      "draft:gone": ["x", NOW],
    }),
  );
  expect(rereadDraft(session, stamped, "draft:team", NOW)).toBeUndefined();
});

it("re-reads only the edited draft on a keystroke", () => {
  saved("draft:team", { text: "Older draft" });
  const { result } = renderHook(() => useDrafts(session));
  const scans = vi.spyOn(Storage.prototype, "key");
  act(() => void writeView(scope, "draft:team", { text: "Older draft!" }));
  expect(scans).not.toHaveBeenCalled();
  expect(result.current.entries.map((entry) => entry.text)).toEqual([
    "Older draft!",
  ]);
  act(() => void writeView(scope, "draft:dm", { text: "New" }));
  expect(result.current.entries).toHaveLength(2);
});

it("clears one draft's text and files, and keeps both when storage can't forget it", () => {
  const files = {
    scope,
    attachments: { upload: vi.fn(() => new Promise(() => {})) },
  };
  const attach = (key: string) =>
    attachmentDraft(
      files as unknown as Parameters<typeof attachmentDraft>[0],
      `${scope}:${key}`,
      "team",
    ).add([new File(["notes"], "notes.txt")]);
  const count = (key: string) =>
    attachmentDraftCount(
      files as unknown as Parameters<typeof attachmentDraftCount>[0],
      `${scope}:${key}`,
    );
  saved("draft:team", { text: "Caption" });
  saved(`draft:team:thread:${root}`, { text: "Thread caption" });
  attach("draft:team");
  attach(`draft:team:thread:${root}`);
  writeView(scope, "draft:team:files", [{ name: "notes.txt" }]);
  writeView(scope, "draft:team:agents", [{ pubkey: root, name: "Ada" }]);

  const remove = vi
    .spyOn(Storage.prototype, "removeItem")
    .mockImplementation(() => {});
  expect(() => clearDraft(files, "draft:team")).toThrow();
  expect(count("draft:team")).toBe(1);
  expect(viewRevision(scope, "draft:team")).not.toBeNull();
  remove.mockRestore();

  clearDraft(files, "draft:team");
  expect(count("draft:team")).toBe(0);
  expect(viewRevision(scope, "draft:team")).toBeNull();
  expect(viewRevision(scope, "draft:team:files")).toBeNull();
  expect(viewRevision(scope, "draft:team:agents")).toBeNull();
  expect(count(`draft:team:thread:${root}`)).toBe(1);
  expect(viewRevision(scope, `draft:team:thread:${root}`)).not.toBeNull();
});

it("labels forward-only drafts and tracks locator changes in full and incremental reads", () => {
  const key = "draft:team";
  const forward = {
    version: 1,
    origin: "https://demo.invalid",
    channelId: "source",
    id: "c".repeat(64),
  };
  saved(key, { text: "", forward });
  const before = readDrafts(session, NOW);
  expect(before.entries[0]).toMatchObject({
    text: "Forwarded message",
    placeholder: true,
    createdAt: NOW,
  });
  expect(readDrafts(session, NOW + 10)).toEqual(before);
  saved(key, { text: "", forward: { ...forward, id: "d".repeat(64) } });
  const next = rereadDraft(session, before, key, NOW + 60);
  expect(next?.entries[0]?.signature).not.toBe(before.entries[0]?.signature);
  expect(next?.entries[0]?.createdAt).toBe(NOW + 60);
  expect(next).toEqual(readDrafts(session, NOW + 60));
});
