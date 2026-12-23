// @vitest-environment jsdom
import "../../../tests/sonner-dom";
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { stubAvatarBrowserApis } from "../agents/avatar-testing";
import { createRelaySession } from "../relay/session";
import type { ChannelMessage, Profile } from "../relay/contracts";
import type { UnreadSnapshot } from "../relay/unread";
import type { GutterMark } from "../conversation/contracts";
import type { Contribution } from "../../plugins/contributions";
import { FlagIcon } from "../../shared/design-system/icons";
import { gutterRuns } from "./message-grouping";
import { GutterMarkRun } from "./GutterMarkRun";

function runFor(rows: readonly ChannelMessage[]) {
  const [run] = gutterRuns(rows, (entry) => !!entry.threadTitle);
  if (!run) throw new Error("Expected a title run");
  return run;
}

stubAvatarBrowserApis();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const row: ChannelMessage = {
  id: "title",
  channelId: "channel",
  authorId: "author",
  content: "Plan the launch",
  threadTitle: true,
  createdAt: 1792152000,
  mentions: [],
  participants: [],
  attachments: [],
  reactions: [],
  replyCount: 3,
};

it("keeps the matching mark stable across reactivation and falls back after refusal or disablement", async () => {
  // jsdom does not expose the native top-layer popover visually.
  const showPopover = HTMLElement.prototype.showPopover;
  HTMLElement.prototype.showPopover = function () {
    this.style.display = "block";
  };
  const owner = createRelaySession(null);
  const listeners = new Set<() => void>();
  const losingOpen = vi.fn(() => true);
  const open = vi.fn(() => true),
    fallback = vi.fn(),
    toggle = vi.fn();
  const mark = (
    id: string,
    value: Partial<GutterMark> = {},
  ): Contribution<GutterMark> => ({
    id,
    key: `example/${id}`,
    pluginId: "example",
    revision: "one",
    title: "Review",
    matches: () => true,
    badge: FlagIcon,
    open,
    ...value,
  });
  const winner = mark("alpha");
  let entries: readonly Contribution<GutterMark>[] = [
    mark("broken", {
      matches() {
        throw new Error("broken matcher");
      },
    }),
    mark("zeta", {
      open: losingOpen,
      title: "Other kind",
    }),
    winner,
  ];
  const registry = {
    snapshot: () => entries,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  try {
    const view = (rows: readonly ChannelMessage[] = [row]) => (
      <ol>
        <li>
          <GutterMarkRun
            run={runFor(rows)}
            renderMembership={(entry) => entry.content}
            session={owner.session}
            profiles={new Map([["author", { name: "Avery" }]])}
            agentPubkeys={new Set()}
            viewer="viewer"
            expanded={false}
            onToggle={toggle}
            onOpenThread={fallback}
            renderHistory={() => null}
            gutterMarks={registry}
          />
        </li>
      </ol>
    );
    const result = render(view());
    const button = screen.getByRole("button", {
      name: "Avery Review: Plan the launch",
    });
    const user = userEvent.setup();
    await user.hover(button);
    await user.click(
      await screen.findByRole("button", {
        name: "Review: Plan the launch by Avery",
      }),
    );
    // A hover row opens the mark's destination, like a modified click.
    expect(open).toHaveBeenCalledWith(row);
    expect(fallback).not.toHaveBeenCalled();
    open.mockClear();
    fireEvent.click(button, { metaKey: true });
    expect(open).toHaveBeenCalledWith(row);
    expect(losingOpen).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();
    act(() => {
      entries = entries.slice(0, 2);
      for (const listener of listeners) listener();
    });
    expect(
      screen.getByRole("button", { name: "Avery Other kind: Plan the launch" }),
    ).toBeVisible();
    act(() => {
      entries = [...entries, winner];
      for (const listener of listeners) listener();
    });
    expect(button).toHaveAccessibleName("Avery Review: Plan the launch");
    fireEvent.click(button, { metaKey: true });
    expect(losingOpen).not.toHaveBeenCalled();
    open.mockReturnValue(false);
    fireEvent.click(button, { ctrlKey: true });
    expect(fallback).toHaveBeenCalledWith(row.id, row.id);
    fallback.mockClear();
    open.mockImplementation(() => {
      throw new Error("unavailable destination");
    });
    fireEvent.click(button, { metaKey: true });
    expect(fallback).toHaveBeenCalledWith(row.id, row.id);
    open.mockClear();
    fallback.mockClear();
    result.rerender(view([row, { ...row, id: "another" }]));
    fireEvent.click(screen.getByRole("button", { name: "2 updates" }), {
      metaKey: true,
    });
    expect(toggle).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();
    result.rerender(view());
    act(() => {
      entries = [];
      for (const listener of listeners) listener();
    });
    const standard = screen.getByRole("button", {
      name: "Avery thread: Plan the launch",
    });
    fireEvent.click(standard, { metaKey: true });
    expect(open).not.toHaveBeenCalled();
    expect(fallback).toHaveBeenCalledWith(row.id, row.id);
  } finally {
    owner.dispose();
    HTMLElement.prototype.showPopover = showPopover;
  }
});

it("groups threads by author, previews unread replies and opens rows and titles through the mark", async () => {
  const showPopover = HTMLElement.prototype.showPopover;
  HTMLElement.prototype.showPopover = function () {
    this.style.display = "block";
  };
  const owner = createRelaySession(null);
  const target = {
    kind: "thread" as const,
    channelId: row.channelId,
    rootId: "a".repeat(64),
  };
  let snapshot: UnreadSnapshot = {
    ...owner.session.unread.snapshot(target),
    coverage: "observed",
    freshness: "observed",
    observedCount: 2,
  };
  const listeners = new Set<() => void>();
  const session: typeof owner.session = {
    ...owner.session,
    unread: {
      ...owner.session.unread,
      snapshot: (key) =>
        key.kind === "thread" && key.rootId === target.rootId
          ? snapshot
          : owner.session.unread.snapshot(key),
      subscribe: (_target, listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  };
  const open = vi.fn((_message: ChannelMessage) => true);
  const fallback = vi.fn();
  const entries: readonly Contribution<GutterMark>[] = [
    {
      id: "review",
      key: "example/review",
      pluginId: "example",
      revision: "one",
      title: "Review",
      matches: (message) => message.id !== "unmatched",
      badge: FlagIcon,
      open,
    },
  ];
  const registry = { snapshot: () => entries, subscribe: () => () => {} };
  const thread = (id: string, authorId: string): ChannelMessage => ({
    ...row,
    id,
    authorId,
    content: `Thread ${id}`,
  });
  const view = (rows: ChannelMessage[], expanded = false) => (
    <ol>
      <li>
        <GutterMarkRun
          run={runFor(rows)}
          renderMembership={(entry) => entry.content}
          session={session}
          profiles={
            new Map([
              ["avery", { name: "Avery" }],
              ["blake", { name: "Blake" }],
              ["casey", { name: "Casey" }],
            ])
          }
          agentPubkeys={new Set()}
          viewer="viewer"
          expanded={expanded}
          onToggle={() => {}}
          onOpenThread={fallback}
          renderHistory={(entry, openTitle) => (
            <button type="button" onClick={openTitle}>
              {`Title ${entry.content}`}
            </button>
          )}
          gutterMarks={registry}
        />
      </li>
    </ol>
  );
  const shown = () => {
    const mark = screen.getByRole("button", { name: /updates$/ });
    return {
      faces: mark.querySelectorAll("img, [data-avatar-fallback]").length,
      chip: mark.textContent?.match(/\+\d+/)?.[0],
    };
  };
  try {
    const one = ["a", "b", "c"].map((id) => thread(id, "avery"));
    const result = render(view(one));
    expect(shown()).toEqual({ faces: 1, chip: "+2" });
    result.rerender(
      view([
        thread("a", "avery"),
        thread("b", "avery"),
        thread("c", "blake"),
        thread("d", "casey"),
        thread("e", "avery"),
      ]),
    );
    expect(shown()).toEqual({ faces: 2, chip: "+3" });
    result.rerender(view([thread("a", "avery"), thread("b", "blake")]));
    expect(shown()).toEqual({ faces: 2, chip: undefined });

    const rows = [
      { ...thread("a", "avery"), id: target.rootId },
      {
        ...row,
        id: "notice",
        content: "Casey joined",
        membership: {
          type: "member_joined" as const,
          actor: "blake",
          target: "casey",
        },
      },
      thread("unmatched", "blake"),
    ];
    result.rerender(view(rows));
    const user = userEvent.setup();
    const trigger = screen.getByRole("button", { name: "2 updates" });
    await user.tab();
    expect(trigger).toHaveFocus();
    expect(screen.getByText("Casey joined")).toBeVisible();
    // A row the mark opens is named for its destination.
    const hoverRow = (name: string) => screen.findByRole("button", { name });
    const preview = await hoverRow("Review: Thread a by Avery");
    expect(screen.getAllByText("Casey joined")).toHaveLength(1);
    expect(preview).toHaveAccessibleDescription(/2\+ unread/i);
    await user.tab();
    expect(preview).toHaveFocus();
    const update = (change: Partial<UnreadSnapshot>) =>
      act(() => {
        snapshot = { ...snapshot, ...change };
        for (const listener of listeners) listener();
      });
    update({ freshness: "stale" });
    expect(preview).toHaveAccessibleDescription(/2\+ unread.*out of date/i);
    update({ observedCount: 0, manual: "local-only" });
    expect(preview).toHaveAccessibleDescription(/marked unread.*this device/i);
    update({ manual: "none" });
    expect(preview).not.toHaveAccessibleDescription();
    expect(preview).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(open).toHaveBeenLastCalledWith(rows[0]);
    expect(fallback).not.toHaveBeenCalled();
    for (const refuse of [
      () => false,
      () => {
        throw new Error("unavailable destination");
      },
    ]) {
      open.mockImplementationOnce(refuse);
      await user.hover(screen.getByRole("button", { name: "2 updates" }));
      await user.click(await hoverRow("Review: Thread a by Avery"));
      expect(fallback).toHaveBeenLastCalledWith(target.rootId, target.rootId);
    }
    fallback.mockClear();
    open.mockClear();
    await user.hover(screen.getByRole("button", { name: "2 updates" }));
    await user.click(await hoverRow("Open thread: Thread unmatched by Blake"));
    expect(open).not.toHaveBeenCalled();
    expect(fallback).toHaveBeenCalledWith("unmatched", "unmatched");

    fallback.mockClear();
    result.rerender(view(rows, true));
    await user.click(screen.getByRole("button", { name: "Title Thread a" }));
    expect(open).toHaveBeenCalledWith(rows[0]);
    expect(fallback).not.toHaveBeenCalled();
    open.mockReturnValueOnce(false);
    await user.click(screen.getByRole("button", { name: "Title Thread a" }));
    expect(fallback).toHaveBeenLastCalledWith(target.rootId, target.rootId);
    open.mockClear();
    await user.click(
      screen.getByRole("button", { name: "Title Thread unmatched" }),
    );
    expect(open).not.toHaveBeenCalled();
    expect(fallback).toHaveBeenLastCalledWith("unmatched", "unmatched");
  } finally {
    owner.dispose();
    HTMLElement.prototype.showPopover = showPopover;
  }
});

it("expands a single mark on a plain click or Enter, even when its mark has a destination", async () => {
  const owner = createRelaySession(null);
  const open = vi.fn((_message: ChannelMessage) => true);
  const fallback = vi.fn();
  const toggle = vi.fn();
  const review: Contribution<GutterMark> = {
    id: "review",
    key: "example/review",
    pluginId: "example",
    revision: "one",
    title: "Review",
    matches: () => true,
    badge: FlagIcon,
    open,
  };
  const view = (
    rows: readonly ChannelMessage[],
    entries: readonly Contribution<GutterMark>[] = [review],
  ) => (
    <ol>
      <li>
        <GutterMarkRun
          run={runFor(rows)}
          renderMembership={(entry) => entry.content}
          session={owner.session}
          profiles={new Map([["author", { name: "Avery" }]])}
          agentPubkeys={new Set()}
          viewer="viewer"
          expanded={false}
          onToggle={toggle}
          onOpenThread={fallback}
          renderHistory={() => null}
          gutterMarks={{ snapshot: () => entries, subscribe: () => () => {} }}
        />
      </li>
    </ol>
  );
  try {
    const user = userEvent.setup();
    const result = render(view([row]));
    const mark = screen.getByRole("button", {
      name: "Avery Review: Plan the launch",
    });
    // Every mark announces its tray, destination or not.
    expect(mark).toHaveAttribute("aria-expanded", "false");
    await user.click(mark);
    expect(toggle).toHaveBeenCalledOnce();
    mark.focus();
    await user.keyboard("{Enter}");
    expect(toggle).toHaveBeenCalledTimes(2);
    expect(open).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();

    // Command/Control-click opens the destination, then the host thread.
    toggle.mockClear();
    await user.keyboard("{Meta>}");
    await user.click(mark);
    expect(open).toHaveBeenLastCalledWith(row);
    expect(fallback).not.toHaveBeenCalled();
    open.mockReturnValueOnce(false);
    await user.click(mark);
    await user.keyboard("{/Meta}");
    expect(fallback).toHaveBeenLastCalledWith(row.id, row.id);
    expect(toggle).not.toHaveBeenCalled();

    toggle.mockClear();
    open.mockClear();
    const { open: _open, ...plain } = review;
    result.rerender(view([row], [plain]));
    expect(mark).toHaveAttribute("aria-expanded", "false");
    await user.click(mark);
    expect(toggle).toHaveBeenCalledOnce();

    toggle.mockClear();
    result.rerender(view([row, { ...row, id: "another" }]));
    await user.click(screen.getByRole("button", { name: "2 updates" }));
    expect(toggle).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();

    // File-only attachment thread titles show their derived attachment label
    // on the gutter mark.
    const fileOnly: ChannelMessage = {
      ...row,
      id: "file-only",
      content: "",
      sourceContent: "![shot.png](<https://relay.test/media/shot.png>)",
      attachments: [
        {
          url: "https://relay.test/media/shot.png",
          kind: "image",
          name: "shot.png",
        },
      ],
    };
    result.rerender(view([fileOnly], [plain]));
    expect(
      screen.getByRole("button", { name: "Avery Review: shot.png" }),
    ).toBeInTheDocument();
  } finally {
    owner.dispose();
  }
});

it("renders shared gutter marks for single, consecutive, and mixed verified relays with effective identity and inline reveal", async () => {
  const showPopover = HTMLElement.prototype.showPopover;
  HTMLElement.prototype.showPopover = function () {
    this.style.display = "block";
  };
  const owner = createRelaySession(null);
  const channels = {
    status: "ready" as const,
    channels: [
      {
        id: "accessible-chat",
        name: "release-ops",
        channelType: "stream" as const,
        members: [],
      },
    ],
  };
  const session = {
    ...owner.session,
    channels: {
      ...owner.session.channels,
      list: () => channels,
      subscribeList: () => () => {},
    },
  };
  const agentId = "agent-nova";
  const agentTwoId = "agent-pixel";
  const profiles = new Map<string, Profile>([
    ["viewer", { name: "Avery" }],
    ["owner-signer", { name: "Blake" }],
    [agentId, { name: "Nova", isAgent: true }],
    [agentTwoId, { name: "Pixel", isAgent: true }],
  ]);
  const agentPubkeys = new Set([agentId, agentTwoId]);
  const { threadTitle: _title, ...baseRow } = row;
  const relayRow = (
    id: string,
    agent: string,
    channelId: string,
    body: string,
    notice = "Relayed for Nova\n\n",
  ): ChannelMessage => ({
    ...baseRow,
    id,
    authorId: "owner-signer",
    replyCount: 0,
    content: `${notice}${body}`,
    relayedFrom: { agent, channelId, verified: true, notice: notice.trim() },
  });
  const singleRelay = relayRow(
    "relay-1",
    agentId,
    "accessible-chat",
    "Deployment checklist verified",
  );
  const restrictedRelay = relayRow(
    "relay-2",
    agentTwoId,
    "restricted-private-chat",
    "Private summary hidden",
    "Relayed for Pixel\n\n",
  );
  const viewerTitle: ChannelMessage = {
    ...row,
    id: "viewer-title",
    authorId: "viewer",
    content: "Release notes thread",
    threadTitle: true,
    replyCount: 2,
  };
  function Harness({ items }: { items: readonly ChannelMessage[] }) {
    const [expanded, setExpanded] = useState(false);
    return (
      <ol>
        <li>
          <GutterMarkRun
            run={{
              ids: items.map((entry) => entry.id),
              items: [...items],
              gutter: [...items],
              memberships: [],
            }}
            renderMembership={() => null}
            session={session}
            profiles={profiles}
            agentPubkeys={agentPubkeys}
            viewer="viewer"
            expanded={expanded}
            onToggle={() => setExpanded((value) => !value)}
            onOpenThread={() => {}}
            renderHistory={(entry, openTitle) => (
              <div data-message-id={entry.id}>
                <button
                  type="button"
                  onClick={entry.relayedFrom ? undefined : openTitle}
                >
                  {entry.id}
                </button>
              </div>
            )}
          />
        </li>
      </ol>
    );
  }
  try {
    const user = userEvent.setup();
    // 1. Single verified relay: effective agent name and accessible source.
    const view = render(<Harness items={[singleRelay]} />);
    const singleMark = screen.getByRole("button", {
      name: "Nova from #release-ops: Deployment checklist verified",
    });

    // Hover preview uses effective agent identity, accessible source, and notice-stripped snippet.
    await user.hover(singleMark);
    expect(
      await screen.findByRole("group", { name: "Message from Nova" }),
    ).toBeVisible();
    const previewRow = await screen.findByRole("button", {
      name: "Show message: Nova from #release-ops: Deployment checklist verified",
    });

    // Selecting relay in preview opens tray and focuses the relay trigger.
    await user.click(previewRow);
    expect(singleMark).toHaveAttribute("aria-expanded", "true");
    const relayTrigger = screen.getByRole("button", { name: "relay-1" });
    expect(relayTrigger).toHaveFocus();

    // Escape collapses tray; plain click toggles it back open and closed.
    await user.keyboard("{Escape}");
    expect(singleMark).toHaveAttribute("aria-expanded", "false");
    await user.click(singleMark);
    expect(singleMark).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "relay-1" })).toBeVisible();
    await user.click(singleMark);
    expect(singleMark).toHaveAttribute("aria-expanded", "false");

    // Cmd/Ctrl+click on single relay mark opens tray and focuses its trigger.
    await user.keyboard("{Meta>}");
    await user.click(singleMark);
    await user.keyboard("{/Meta}");
    expect(singleMark).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "relay-1" })).toHaveFocus();
    await user.keyboard("{Escape}");

    // 2. Mixed viewer-authored title + 2 verified relays across signer sides:
    // ONE mark with combined count (2 faces + +1) and restricted channel name omitted.
    view.rerender(
      <Harness items={[viewerTitle, singleRelay, restrictedRelay]} />,
    );
    const [mixedMark] = screen.getAllByRole("button", { name: "3 updates" });
    if (!mixedMark) throw new Error("Missing mixed gutter mark");
    expect(screen.getAllByRole("button", { name: "3 updates" })).toHaveLength(
      1,
    );
    expect(mixedMark.textContent).toContain("+1");

    // Unhover and move pointer away so collapse's pointermove guard clears before hovering again.
    await user.unhover(mixedMark);
    fireEvent.pointerMove(document.body, { clientX: 10, clientY: 10 });
    await user.hover(mixedMark);
    expect(
      await screen.findByRole("button", {
        name: "Open thread: Release notes thread by Avery",
      }),
    ).toBeVisible();
    const restrictedPreview = await screen.findByRole("button", {
      name: "Show message: Pixel: Private summary hidden",
    });
    expect(restrictedPreview.textContent).not.toContain(
      "restricted-private-chat",
    );
    expect(restrictedPreview.textContent).not.toContain("from ");

    // Clicking the restricted relay preview opens the tray and focuses that relay.
    await user.click(restrictedPreview);
    expect(screen.getByRole("button", { name: "relay-1" })).toBeVisible();
    expect(screen.getByRole("button", { name: "relay-2" })).toHaveFocus();
    expect(screen.getByRole("button", { name: "viewer-title" })).toBeVisible();
    await user.click(mixedMark);
    expect(mixedMark).toHaveAttribute("aria-expanded", "false");

    // 3. Quiet verified-relay thread title (audience="agents" + threadTitle):
    // uses verified agent name and strips relay notice in mark and hover preview.
    const quietRelayedTitle: ChannelMessage = {
      ...row,
      id: "quiet-title",
      authorId: "viewer",
      audience: "agents",
      threadTitle: true,
      threadTitleFromEdit: true,
      replyCount: 0,
      content: "Relayed for Nova\n\nQuiet title update",
      relayedFrom: {
        agent: agentId,
        verified: true,
        notice: "Relayed for Nova",
      },
    };
    view.rerender(<Harness items={[quietRelayedTitle]} />);
    const quietMark = screen.getByRole("button", {
      name: "Nova thread: Quiet title update",
    });
    expect(quietMark).toBeVisible();
    await user.unhover(quietMark);
    fireEvent.pointerMove(document.body, { clientX: 20, clientY: 20 });
    await user.hover(quietMark);
    expect(
      await screen.findByRole("button", {
        name: "Open thread: Quiet title update by Nova",
      }),
    ).toBeVisible();
  } finally {
    owner.dispose();
    HTMLElement.prototype.showPopover = showPopover;
  }
});

it("bounds focus restoration after collapse when reveal stays unsettled", () => {
  const showPopover = HTMLElement.prototype.showPopover;
  HTMLElement.prototype.showPopover = function () {
    this.setAttribute("data-popover-open", "");
  };
  const owner = createRelaySession(null);
  const previousResizeObserver = globalThis.ResizeObserver;
  // Use the rAF path directly so fake animation frames step deterministically.
  // @ts-expect-error test overrides ResizeObserver
  globalThis.ResizeObserver = undefined;
  vi.useFakeTimers({
    toFake: ["requestAnimationFrame", "cancelAnimationFrame"],
  });
  try {
    const relayRow: ChannelMessage = {
      id: "unsettled-relay",
      channelId: "channel",
      authorId: "viewer",
      content: "Relayed for Nova\n\nStill settling",
      createdAt: 1775251200,
      replyCount: 0,
      participants: [],
      mentions: [],
      attachments: [],
      reactions: [],
      relayedFrom: {
        agent: "agent-nova",
        verified: true,
        notice: "Relayed for Nova",
      },
    };
    const profiles = new Map<string, Profile>([
      ["agent-nova", { name: "Nova", isAgent: true }],
    ]);
    const agents = new Set(["agent-nova"]);
    function Harness() {
      const [expanded, setExpanded] = useState(true);
      const [, setTick] = useState(0);
      return (
        <div>
          <ol>
            <li>
              <GutterMarkRun
                run={{
                  ids: [relayRow.id],
                  items: [relayRow],
                  gutter: [relayRow],
                  memberships: [],
                }}
                renderMembership={() => null}
                session={owner.session}
                profiles={profiles}
                agentPubkeys={agents}
                viewer="viewer"
                expanded={expanded}
                onToggle={() => setExpanded((current) => !current)}
                onReveal={() => {
                  setTick((count) => count + 1);
                  return false;
                }}
                renderHistory={(entry) => (
                  <button type="button">{entry.id}</button>
                )}
              />
            </li>
          </ol>
          <button type="button">Other control</button>
        </div>
      );
    }
    render(<Harness />);
    const mark = screen.getByRole("button", { name: "Nova: Still settling" });
    const other = screen.getByRole("button", { name: "Other control" });
    fireEvent.click(mark);
    expect(mark).toHaveAttribute("aria-expanded", "false");

    // Collapse hands focus back to the mark even while reveal stays unsettled,
    // and keeps re-focusing it if focus drops before the retry cap completes.
    act(() => {
      vi.advanceTimersToNextFrame();
    });
    expect(mark).toHaveFocus();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    mark.blur();
    expect(mark).not.toHaveFocus();
    act(() => {
      vi.advanceTimersToNextFrame();
    });
    expect(mark).toHaveFocus();

    // Once the 12-pass retry cap completes while focus stays on the mark, no
    // further animation frames are scheduled and blurring no longer re-focuses it.
    act(() => {
      for (let i = 0; i < 20; i++) vi.advanceTimersToNextFrame();
    });
    expect(mark).toHaveFocus();
    expect(vi.getTimerCount()).toBe(0);
    mark.blur();
    expect(mark).not.toHaveFocus();
    act(() => {
      for (let i = 0; i < 10; i++) vi.advanceTimersToNextFrame();
    });
    expect(mark).not.toHaveFocus();
    expect(vi.getTimerCount()).toBe(0);

    other.focus();
    expect(other).toHaveFocus();
  } finally {
    vi.useRealTimers();
    globalThis.ResizeObserver = previousResizeObserver;
    owner.dispose();
    HTMLElement.prototype.showPopover = showPopover;
  }
});
