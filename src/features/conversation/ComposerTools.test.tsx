// @vitest-environment jsdom
import {
  Activity,
  type ComponentType,
  type ReactNode,
  useContext,
  useEffect,
} from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  MenuItem,
  MenuPopup,
  MenuRoot,
} from "../../shared/design-system/ui/Menu";
import type { RelaySession } from "../relay/session";
import { bundledContribution } from "../../plugins/provenance";
import { ComposerMenuContext } from "./composer-menu";
import { ComposerTools } from "./ComposerTools";
import type {
  ComposerMenuRowProps,
  ComposerTool,
  ContributionReader,
} from "./contracts";
import { InsertTeamContext, type InsertTeam } from "./insert-team";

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

it("moves our tool to its own menu row, and keeps an installed one mounted with a row the host draws", async () => {
  const chosen: string[] = [];
  const listed = [
    {
      ...tool("example.snippets", "Snippets"),
      menuComponent: ({
        Row,
      }: {
        Row: ComponentType<ComposerMenuRowProps>;
      }) => (
        <Row label="Insert snippet" onSelect={() => chosen.push("snippet")} />
      ),
    },
    tool("example.stickers", "Stickers"),
  ];
  bundledContribution(listed[0] as object);
  const host = {
    ...props,
    registry: { snapshot: () => listed as never, subscribe: () => () => {} },
  };
  const hidden = new Set([
    "example.snippets/Snippets",
    "example.stickers/Stickers",
  ]);
  const { rerender } = render(<ComposerTools {...host} />);
  expect(names()).toEqual(["Snippets", "Stickers"]);
  rerender(<ComposerTools {...host} hidden={hidden} />);
  expect(names()).toEqual(["Stickers"]);
  render(
    <MenuRoot open>
      <MenuPopup>
        <ComposerTools
          {...host}
          hidden={hidden}
          menu
          installedRow={(key, title) => (
            <MenuItem>{`${title} (${key})`}</MenuItem>
          )}
        />
      </MenuPopup>
    </MenuRoot>,
  );
  expect(screen.getAllByRole("menuitem").map((row) => row.textContent)).toEqual(
    ["Insert snippet", "Stickers (example.stickers/Stickers)"],
  );
  fireEvent.click(screen.getByRole("menuitem", { name: "Insert snippet" }));
  await waitFor(() => expect(chosen).toEqual(["snippet"]));
});

it("tells only a bundled tool left on a compacted toolbar to draw compact, and how many faces are left out", () => {
  type Seen = { compact?: true; audience?: { overflow?: number } };
  const draw =
    (id: string) =>
    ({ compact, audience }: Seen) => (
      <button type="button">
        {`${id}${compact ? " icon" : ""}${audience?.overflow ? ` +${audience.overflow}` : ""}`}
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
  const host = {
    ...props,
    registry: { snapshot: () => listed as never, subscribe: () => () => {} },
    audience: {
      recipients: [],
      named: false,
      overflow: 2,
      only: () => {},
      toggle: () => {},
    },
  };
  const { rerender } = render(<ComposerTools {...host} />);
  expect(names()).toEqual(["Polls", "Stickers +2"]);
  rerender(<ComposerTools {...host} compact />);
  expect(names()).toEqual(["Polls", "Stickers icon +2"]);
});

it("draws tools and host controls by order, leaves out each hidden tool alone, and gives a row the menu's anchor and hold", async () => {
  type Given = { anchor(): HTMLElement | null; hold(): () => void };
  const chosen: Given[] = [];
  const row =
    (label: string) =>
    ({
      Row,
      anchor,
      hold,
    }: Given & { Row: ComponentType<ComposerMenuRowProps> }) => (
      <Row label={label} onSelect={() => chosen.push({ anchor, hold })} />
    );
  const listed = [
    // Registered first, ordered later: the order decides.
    { ...tool("example.snippets", "Snippets"), menuComponent: row("Snippet") },
    {
      ...tool("example.stickers", "Stickers"),
      order: -40,
      menuComponent: row("Stickers"),
    },
    { ...tool("example.mentions", "Mentions"), order: -100 },
  ];
  for (const item of listed) bundledContribution(item);
  const host = {
    ...props,
    registry: { snapshot: () => listed as never, subscribe: () => () => {} },
    host: [
      {
        key: "attach",
        order: -30,
        node: (
          <button type="button" key="attach">
            Attach
          </button>
        ),
      },
    ],
    renderLeading: (tools: ReactNode) => <fieldset>{tools}</fieldset>,
  };
  const { rerender } = render(<ComposerTools {...host} />);
  expect(names()).toEqual(["Mentions", "Stickers", "Attach", "Snippets"]);
  // Only the recipients' tool draws inside the leading group.
  expect(screen.getByRole("group").textContent).toBe("Mentions");
  rerender(
    <ComposerTools {...host} hidden={new Set(["example.snippets/Snippets"])} />,
  );
  expect(names()).toEqual(["Mentions", "Stickers", "Attach"]);
  const anchor = document.createElement("button");
  const released: string[] = [];
  const menu = {
    anchor: () => anchor,
    hold: () => () => released.push("released"),
  };
  const all = new Set([
    "example.snippets/Snippets",
    "example.stickers/Stickers",
  ]);
  render(
    <MenuRoot open>
      <MenuPopup>
        <ComposerMenuContext value={menu}>
          <ComposerTools
            {...host}
            host={[
              {
                key: "attach",
                order: -30,
                node: <MenuItem>Attach files</MenuItem>,
              },
            ]}
            hidden={all}
            menu
          />
        </ComposerMenuContext>
      </MenuPopup>
    </MenuRoot>,
  );
  // The menu keeps the row's order: the last to leave comes first.
  expect(
    screen.getAllByRole("menuitem").map((item) => item.textContent),
  ).toEqual(["Stickers", "Attach files", "Snippet"]);
  fireEvent.click(screen.getByRole("menuitem", { name: "Stickers" }));
  await waitFor(() => expect(chosen).toHaveLength(1));
  expect(chosen[0]?.anchor()).toBe(anchor);
  chosen[0]?.hold()();
  expect(released).toEqual(["released"]);
});

it("lets go of a tool's forgotten holds when it is turned off or leaves", () => {
  let held = 0;
  const menu = {
    anchor: () => null,
    hold: () => {
      held += 1;
      return () => {
        held -= 1;
      };
    },
  };
  // A row that takes a hold whenever it's enabled and never lets go.
  const listed = [
    {
      ...tool("example.stickers", "Stickers"),
      menuComponent: function Forgetful({
        Row,
        hold,
        disabled,
      }: {
        Row: ComponentType<ComposerMenuRowProps>;
        hold(): () => void;
        disabled: boolean;
      }) {
        useEffect(() => {
          if (!disabled) hold();
        }, [hold, disabled]);
        return <Row label="Stickers" />;
      },
    },
  ];
  bundledContribution(listed[0] as object);
  const view = (disabled: boolean) => (
    <MenuRoot open>
      <MenuPopup>
        <ComposerMenuContext value={menu}>
          <ComposerTools
            {...props}
            disabled={disabled}
            registry={{
              snapshot: () => listed as never,
              subscribe: () => () => {},
            }}
            hidden={new Set(["example.stickers/Stickers"])}
            menu
          />
        </ComposerMenuContext>
      </MenuPopup>
    </MenuRoot>
  );
  const { rerender, unmount } = render(view(false));
  expect(held).toBe(1);
  rerender(view(true));
  expect(held).toBe(0);
  rerender(view(false));
  expect(held).toBe(1);
  unmount();
  expect(held).toBe(0);
});
