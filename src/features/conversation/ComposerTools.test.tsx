// @vitest-environment jsdom
import { Activity, useContext } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { RelaySession } from "../relay/session";
import { ComposerTools } from "./ComposerTools";
import type { ComposerTool, ContributionReader } from "./contracts";
import { InsertTeamContext, type InsertTeam } from "./insert-team";
import { bundledContribution } from "../../plugins/provenance";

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

it("keeps a hidden tool's commands retired after its workspace is shown again", () => {
  const typed: string[] = [];
  const saved: Array<(text: string) => boolean> = [];
  const typing = {
    ...tool("example.snippets", "Snippets"),
    component: ({ insertText }: { insertText: (text: string) => boolean }) => {
      saved.push(insertText);
      return null;
    },
  };
  const listed = [typing];
  const host = {
    ...props,
    registry: {
      snapshot: () => listed as never,
      subscribe: () => () => {},
    },
    insertText: (text: string) => {
      typed.push(text);
      return true;
    },
  };
  const view = (mode: "visible" | "hidden") => (
    <Activity mode={mode}>
      <ComposerTools {...host} />
    </Activity>
  );
  const { rerender } = render(view("visible"));
  const first = saved.at(-1);
  expect(first?.("one")).toBe(true);
  rerender(view("hidden"));
  rerender(view("visible"));
  expect(first?.("stale")).toBe(false);
  expect(saved.at(-1)?.("two")).toBe(true);
  expect(typed).toEqual(["one", "two"]);
});

it("gives a bundled tool alone the team insert, until the tool goes", () => {
  const seen = new Map<string, InsertTeam | undefined>();
  const inserter = (pluginId: string) => ({
    ...tool(pluginId, pluginId),
    component: function Inserter() {
      const insertTeam = useContext(InsertTeamContext);
      seen.set(pluginId, insertTeam);
      return null;
    },
  });
  const listed = [inserter("buzz.mentions"), inserter("example.plugin")];
  bundledContribution(listed[0] as never);
  const insertTeam = vi.fn(() => true);
  const view = render(
    <ComposerTools
      {...props}
      insertTeam={insertTeam}
      registry={{ snapshot: () => listed as never, subscribe: () => () => {} }}
    />,
  );
  expect(seen.get("example.plugin")).toBeUndefined();
  const insert = seen.get("buzz.mentions");
  const crew = [{ pubkey: "a".repeat(64), name: "Mic" }];
  expect(insert?.(crew, "Crew")).toBe(true);
  expect(insertTeam).toHaveBeenCalledExactlyOnceWith(crew, "Crew");
  view.unmount();
  expect(insert?.(crew, "Crew")).toBe(false);
  expect(insertTeam).toHaveBeenCalledOnce();
});

it("tells only a bundled tool how many faces are left out", () => {
  const draw =
    (id: string) =>
    ({ audience }: { audience?: { overflow?: number } }) => (
      <button type="button">
        {`${id}${audience?.overflow ? ` +${audience.overflow}` : ""}`}
      </button>
    );
  const ours = {
    ...tool("example.stickers", "Stickers"),
    component: draw("Stickers"),
  };
  bundledContribution(ours);
  const theirs = {
    ...tool("example.polls", "Polls"),
    component: draw("Polls"),
  };
  const listed = [ours, theirs];
  render(
    <ComposerTools
      {...props}
      registry={{ snapshot: () => listed as never, subscribe: () => () => {} }}
      audience={{
        recipients: [],
        named: false,
        overflow: 2,
        only: () => {},
        toggle: () => {},
      }}
    />,
  );
  expect(names()).toEqual(["Polls", "Stickers +2"]);
});
