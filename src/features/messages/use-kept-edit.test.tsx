// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readView, writeView } from "../../shared/view-state";
import type { ChannelMessage } from "../relay/contracts";
import { useKeptEdit } from "./use-kept-edit";

beforeEach(() => localStorage.clear());
afterEach(() => cleanup());

const message = (id: string): ChannelMessage => ({
  id,
  channelId: "channel",
  authorId: "viewer",
  createdAt: 10,
  content: "Original message",
  replyCount: 0,
  participants: [],
  mentions: [],
  attachments: [],
  reactions: [],
});
const keep = (id: string, text: string) =>
  writeView("scope", "edit:channel", {
    id,
    base: "Original message",
    draft: { text, recipients: [] },
  });

it("discards only the kept rewrite its confirmation names", () => {
  const chosen = message("b".repeat(64));
  const editableRow = (id: string) => (id === chosen.id ? chosen : undefined);
  const { result } = renderHook(() =>
    useKeptEdit({
      scope: "scope",
      key: "edit:channel",
      resume: false,
      find: () => undefined,
      subscribe: () => () => {},
      ready: true,
      blocked: false,
      reopen: () => true,
      close: () => {},
    }),
  );
  const older = "a".repeat(64);
  keep(older, "Rewritten older");
  // Without a confirmation naming it, as after another report replaced the
  // notice, Edit only asks again.
  for (let i = 0; i < 2; i++)
    expect(result.current.open(chosen, editableRow, false, undefined)).toEqual({
      discard: older,
    });
  // The record now holds a rewrite of another message, as from another window.
  const other = "c".repeat(64);
  keep(other, "Rewritten other");
  expect(result.current.open(chosen, editableRow, false, older)).toEqual({
    discard: other,
  });
  expect(readView("scope", "edit:channel", null)).toMatchObject({
    id: other,
    draft: { text: "Rewritten other" },
  });
  expect(result.current.open(chosen, editableRow, false, other)).toEqual({
    row: chosen,
    kept: undefined,
    redirected: false,
  });
  expect(readView("scope", "edit:channel", null)).toBeNull();
});

it("marks only kept edits closed when a new draft is written, preserving stored metadata", () => {
  const { result } = renderHook(() =>
    useKeptEdit({
      scope: "scope",
      key: "edit:channel",
      resume: false,
      find: () => undefined,
      subscribe: () => () => {},
      ready: true,
      blocked: false,
      reopen: () => true,
      close: () => {},
    }),
  );
  // Ordinary drafts and incomplete edit records are not kept edits. In
  // particular, marking a draft would notify its editor of a competing write.
  for (const record of [
    { text: "Held draft", recipients: [] },
    { id: "message", base: 42, draft: { text: "Rewrite", recipients: [] } },
  ]) {
    writeView("scope", "edit:channel", record);
    act(() => result.current.drafted());
    expect(readView("scope", "edit:channel", null)).toEqual(record);
    const row = message("message");
    expect(
      result.current.open(row, () => row, true, undefined),
    ).toBeUndefined();
  }
  const record = {
    id: "message",
    base: "Original message",
    draft: { text: "Rewrite", recipients: [] },
    extension: "preserved",
  };
  writeView("scope", "edit:channel", record);
  act(() => result.current.drafted());
  expect(readView("scope", "edit:channel", null)).toEqual({
    ...record,
    resume: false,
  });
});
