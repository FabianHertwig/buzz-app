// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { RelaySession } from "../relay/session";
import { ComposerTools } from "./ComposerTools";
import type { ComposerTool, ContributionReader } from "./contracts";

afterEach(cleanup);

// Two unrelated plugins: a word count beside Send, a snippet picker in the row.
const tool = (pluginId: string, id: string, placement?: "send") => ({
  id,
  title: id,
  key: `${pluginId}/${id}`,
  pluginId,
  revision: "one",
  ...(placement ? { placement } : {}),
  component: () => <button type="button">{id}</button>,
});
const tools = [
  tool("example.snippets", "Snippets"),
  tool("example.word-count", "Word count", "send"),
];
const registry: ContributionReader<ComposerTool> = {
  snapshot: () => tools as never,
  subscribe: () => () => {},
};
const props = {
  registry,
  session: {} as RelaySession,
  scope: "scope",
  channelId: "channel",
  disabled: false,
  recipients: [],
  insertText: () => false,
  insertMention: () => false,
  insertMentions: () => false,
  replaceRecipients: () => false,
  insertResource: () => "no" as const,
  focus: () => {},
};
const names = () => screen.getAllByRole("button").map((b) => b.textContent);

it("draws a tool placed beside Send only where the host puts those", () => {
  const { rerender } = render(<ComposerTools {...props} />);
  expect(names()).toEqual(["Snippets"]);
  rerender(<ComposerTools {...props} placement="send" />);
  expect(names()).toEqual(["Word count"]);
});
