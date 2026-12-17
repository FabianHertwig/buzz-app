// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { ComponentProps } from "react";
import { readyAgentChoices } from "../../features/agents/test-fakes";
import type { MessageComposerProps } from "../../features/messages/MessageComposer";
import type { Navigation } from "../../features/navigation/controller";
import type { RelaySession } from "../../features/relay/session";
import { createRelaySession } from "../../features/relay/session";
import {
  bounds,
  keypair,
  metadata,
  roster,
  signed,
} from "../../features/relay/testing";
import { PublishRejected } from "../../features/relay/outbox";
import type { RelayEvent } from "../../features/relay/events";
import { askWorkspaceId } from "../../features/solo/ask-workspace";
import { registerAskSidePane } from "../../features/solo/ask-side-pane";
import type { SoloDraft } from "../../features/solo/SoloDraft";
import { AgentAsk } from "./AgentAsk";
import { ToastProvider } from "../../shared/design-system/ui/Toast";

vi.mock("../../features/solo/SoloDraft", () => ({
  SoloDraft: ({ compact, onStarted }: ComponentProps<typeof SoloDraft>) => (
    <>
      <textarea
        aria-label={`Message ${compact?.recipient.name}`}
        defaultValue={sessionStorage.getItem(compact?.draftKey ?? "") ?? ""}
        onChange={(event) =>
          sessionStorage.setItem(compact?.draftKey ?? "", event.target.value)
        }
      />
      {compact?.promptAccessory}
      <button type="button" onClick={() => onStarted("new-chat")}>
        Start Ask chat
      </button>
    </>
  ),
}));

vi.mock("../../features/messages/MessageComposer", () => ({
  MessageComposer: ({ label }: MessageComposerProps) => (
    <textarea aria-label={label} />
  ),
}));

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  localStorage.clear();
});

function fixture(recentCount = 0) {
  const first = { pubkey: "a".repeat(64), name: "First agent" };
  const second = { pubkey: "b".repeat(64), name: "Second agent" };
  const choices = readyAgentChoices([first, second]);
  for (const choice of choices.selectable) choice.managed = false;
  const list = {
    status: "ready",
    channels: [
      ...Array.from({ length: recentCount }, (_, index) => ({
        id: `recent-${index}`,
        name: `Recent chat ${index + 1}`,
        channelType: "solo",
        private: true,
        lastActivityAt: 100 - index,
      })),
      {
        id: "first-chat",
        name: "First chat",
        channelType: "solo",
        private: true,
      },
      {
        id: "archived-chat",
        name: "Archived chat",
        channelType: "solo",
        private: true,
        archived: true,
      },
      {
        id: "second-chat",
        name: "Second chat",
        channelType: "solo",
        private: true,
      },
    ],
  };
  const assign = vi.fn().mockResolvedValue(undefined);
  const preferences = {
    status: "ready",
    data: {
      sections: [{ id: "workspace", name: "Project workspace" }],
      assignments: {
        ...Object.fromEntries(
          Array.from({ length: recentCount }, (_, index) => [
            `recent-${index}`,
            askWorkspaceId(first.pubkey),
          ]),
        ),
        "first-chat": askWorkspaceId(first.pubkey),
        "archived-chat": askWorkspaceId(first.pubkey),
        "second-chat": askWorkspaceId(second.pubkey),
      },
      muted: [],
    },
  };
  const history = {
    status: "ready",
    rows: [
      {
        id: "hello",
        channelId: "second-chat",
        authorId: second.pubkey,
        content: "Hello from the session",
        threadTitle: true,
        attachments: [],
        mentions: [],
      },
    ],
    hasMore: false,
  };
  const profiles = new Map();
  const subscribe = () => () => {};
  const ensure = async () => {};
  const typing = [{ pubkey: second.pubkey, channelId: "second-chat" }];
  const session = {
    unread: createRelaySession(null).session.unread,
    scope: "wss://ask-inline-agent-picker.test:viewer",
    typing: { subscribe, snapshot: () => typing },
    agentChoices: {
      subscribe,
      snapshot: () => choices,
      retain: subscribe,
      ensure,
    },
    channels: {
      subscribeList: subscribe,
      list: () => list,
      ensureList: () => {},
      ensure: () => {},
      subscribeWindow: subscribe,
      window: () => history,
    },
    media: () => undefined,
    profiles: { subscribe, snapshot: () => profiles, ensure },
    sidebarPreferences: {
      subscribe,
      snapshot: () => preferences,
      ensure,
      writable: true,
      assign,
    },
  } as unknown as RelaySession;
  const navigation = {
    open: vi.fn(),
    snapshot: () => ({ attempt: { id: "current" } }),
    subscribe,
  } as unknown as Navigation;
  return { session, navigation, assign };
}

it("reattaches on entry but leaves earlier Ask history in view after paging", async () => {
  const { session, navigation } = fixture();
  const latest = session.channels.window("second-chat");
  const older = {
    ...latest,
    rows: latest.rows.map((row) => ({
      ...row,
      id: "earlier",
      content: "An earlier answer",
    })),
    hasNewer: true,
    hasMore: false,
  };
  let history: typeof latest = older;
  const listeners = new Set<() => void>();
  const update = (next: typeof history) => {
    history = next;
    for (const listener of listeners) listener();
  };
  const attach = vi.fn(() =>
    update({ ...latest, hasNewer: false, hasMore: true }),
  );
  Object.assign(session.channels, {
    window: () => history,
    subscribeWindow: (_id: string, listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    attach,
    loadOlder: () => update(older),
  });
  const user = userEvent.setup();
  render(<AgentAsk session={session} navigation={navigation} />);
  await user.click(screen.getByRole("button", { name: "Ask an agent" }));
  await user.click(
    screen.getByRole("button", { name: "Choose agent. Selected: First agent" }),
  );
  await user.click(screen.getByRole("button", { name: "Second agent" }));
  await user.click(screen.getByRole("button", { name: "Second chat" }));
  expect(attach).toHaveBeenCalledWith("second-chat");
  await user.click(
    screen.getByRole("button", { name: "Load earlier messages" }),
  );
  expect(attach).toHaveBeenCalledOnce();
  expect(await screen.findByText("An earlier answer")).toBeVisible();
});

it("shows a rejected Ask message and retries the original signed message", async () => {
  const { session, navigation } = fixture();
  const viewer = keypair(),
    authority = keypair();
  const publish = vi.fn(async (_event: RelayEvent) => {});
  publish.mockRejectedValueOnce(new PublishRejected("Temporarily refused"));
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: authority.pubkey,
      scope: "https://ask.example",
      media: () => undefined,
      query: async (filters) =>
        filters.some((f) => f.kinds?.includes(39002))
          ? [
              roster(authority, "second-chat", [viewer.pubkey]),
              metadata(authority, "second-chat", "Second chat"),
            ]
          : filters.some((f) => f.kinds?.includes(9))
            ? [
                bounds(authority, "second-chat", "head", {
                  has_more: false,
                  next_cursor: null,
                }),
              ]
            : [],
      writer: { sign: async (event) => signed(viewer, event), publish },
    },
    { outboxStorage: { load: () => [], save() {} } },
  );
  onTestFinished(owner.dispose);
  await owner.session.read([
    { kinds: [39000, 39002], "#d": ["second-chat"], limit: 10 },
  ]);
  await owner.session.outbox?.ready();
  owner.session.messages.send("second-chat", "Keep my question");
  await waitFor(() =>
    expect(owner.session.outbox?.snapshot()[0]?.delivery).toBe("failed"),
  );
  Object.assign(session, {
    viewer: viewer.pubkey,
    messages: owner.session.messages,
    channels: {
      ...session.channels,
      ensure: owner.session.channels.ensure,
      window: owner.session.channels.window,
      subscribeWindow: owner.session.channels.subscribeWindow,
    },
  });
  const user = userEvent.setup();
  render(<AgentAsk session={session} navigation={navigation} />);
  await user.click(screen.getByRole("button", { name: "Ask an agent" }));
  await user.click(
    screen.getByRole("button", { name: "Choose agent. Selected: First agent" }),
  );
  await user.click(screen.getByRole("button", { name: "Second agent" }));
  await user.click(screen.getByRole("button", { name: "Second chat" }));
  expect(await screen.findByText("Keep my question")).toBeVisible();
  expect(
    await screen.findByText("Couldn’t send this message."),
  ).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
  expect(publish.mock.calls[1]?.[0]).toEqual(publish.mock.calls[0]?.[0]);
  await waitFor(() =>
    expect(
      screen.queryByRole("button", { name: "Retry" }),
    ).not.toBeInTheDocument(),
  );
  expect(screen.getByText("Keep my question")).toBeVisible();
});

it("keeps a temporary chat ongoing before filing it, and leaves it in Ask if that change is refused", async () => {
  const { session, navigation, assign } = fixture();
  const base = {
    channelId: "second-chat",
    version: "current",
    canEdit: true,
    name: "Second chat",
    description: "Preserve the source links",
    ttlSeconds: 604800,
  };
  const save = vi
    .fn()
    .mockRejectedValueOnce(new Error("Refused"))
    .mockResolvedValueOnce(undefined);
  Object.assign(session, {
    channelDetails: {
      available: true,
      snapshot: () => undefined,
      load: async () => base,
      save,
    },
  });
  const user = userEvent.setup();
  render(
    <ToastProvider>
      <AgentAsk session={session} navigation={navigation} />
    </ToastProvider>,
  );
  await user.click(screen.getByRole("button", { name: "Ask an agent" }));
  await user.click(
    screen.getByRole("button", { name: "Choose agent. Selected: First agent" }),
  );
  await user.click(screen.getByRole("button", { name: "Second agent" }));
  await user.click(screen.getByRole("button", { name: "Second chat" }));
  const move = async () => {
    await user.click(screen.getByRole("button", { name: "Chat actions" }));
    (
      await screen.findByRole("menuitem", { name: "Move to workspace" })
    ).focus();
    await user.keyboard("{ArrowRight}");
    await user.click(
      await screen.findByRole("menuitem", { name: "Project workspace" }),
    );
  };
  await move();
  await screen.findByText("Could not move the chat. Try again.");
  expect(assign).not.toHaveBeenCalled();
  expect(navigation.open).not.toHaveBeenCalled();
  let finish!: () => void;
  assign.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  await move();
  await user.keyboard("{Escape}");
  expect(screen.getByRole("button", { name: "Back to Ask" })).toBeDisabled();
  expect(navigation.open).not.toHaveBeenCalled();
  await act(async () => finish());
  await waitFor(() =>
    expect(assign).toHaveBeenCalledWith("second-chat", "workspace"),
  );
  expect(save).toHaveBeenLastCalledWith(base, {
    ...base,
    ttlSeconds: undefined,
  });
  expect(navigation.open).toHaveBeenCalledWith(
    expect.objectContaining({ channelId: "second-chat" }),
  );
});

it("offers every unarchived recent chat without a reveal action", async () => {
  const { session, navigation } = fixture(5);
  const user = userEvent.setup();
  render(<AgentAsk session={session} navigation={navigation} />);
  await user.click(screen.getByRole("button", { name: "Ask an agent" }));
  expect(screen.getByRole("button", { name: "First chat" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Archived chat" })).toBeNull();
  for (let index = 1; index <= 5; index++)
    expect(
      screen.getByRole("button", { name: `Recent chat ${index}` }),
    ).toBeVisible();
  expect(
    screen.queryByRole("button", { name: /See all|See fewer/ }),
  ).toBeNull();
});

it("switches between recent chats and agents in the same panel", async () => {
  const { session, navigation, assign } = fixture();
  const user = userEvent.setup();
  render(<AgentAsk session={session} navigation={navigation} />);
  await user.click(screen.getByRole("button", { name: "Ask an agent" }));
  expect(screen.getByRole("button", { name: "First chat" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Archived chat" })).toBeNull();

  await user.type(
    screen.getByRole("textbox", { name: "Message First agent" }),
    "Keep this draft",
  );

  let picker = screen.getByRole("button", {
    name: "Choose agent. Selected: First agent",
  });
  await user.click(picker);
  expect(screen.queryByRole("button", { name: "First chat" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Edit list" }));
  expect(
    screen.getByRole("heading", { name: "Available agents" }),
  ).toBeVisible();
  const search = screen.getByRole("searchbox", { name: "Search agents" });
  expect(search).toHaveFocus();
  await user.type(search, "First");
  expect(screen.queryByRole("checkbox", { name: "Second agent" })).toBeNull();
  await user.click(screen.getByRole("checkbox", { name: "First agent" }));
  await user.clear(search);
  await user.click(screen.getByRole("checkbox", { name: "Second agent" }));
  await user.click(screen.getByRole("button", { name: "Done" }));
  expect(screen.queryByRole("button", { name: "First agent" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Second agent" })).toBeNull();
  expect(screen.getByRole("button", { name: "Edit list" })).toHaveFocus();
  expect(
    screen.getByRole("textbox", { name: "Message First agent" }),
  ).toHaveValue("Keep this draft");

  await user.click(screen.getByRole("button", { name: "Edit list" }));
  await user.click(screen.getByRole("checkbox", { name: "Second agent" }));
  await user.keyboard("{Escape}");
  expect(screen.getByRole("button", { name: "Edit list" })).toHaveFocus();
  await user.keyboard("{Escape}{Escape}");
  await user.click(screen.getByRole("button", { name: "Ask an agent" }));
  picker = screen.getByRole("button", {
    name: "Choose agent. Selected: First agent",
  });
  await user.click(picker);
  expect(screen.queryByRole("button", { name: "First agent" })).toBeNull();
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Second agent" })).toBeVisible(),
  );
  expect(
    screen.getByRole("textbox", { name: "Message First agent" }),
  ).toHaveValue("Keep this draft");
  await user.click(screen.getByRole("button", { name: "Edit list" }));
  await user.click(screen.getByRole("checkbox", { name: "First agent" }));
  await user.click(screen.getByRole("button", { name: "Done" }));
  expect(screen.getByRole("button", { name: "First agent" })).toHaveAttribute(
    "aria-current",
    "true",
  );
  picker.focus();
  await user.keyboard("{ArrowDown}{ArrowDown}{Enter}");

  expect(screen.queryByRole("region", { name: "Your agents" })).toBeNull();
  expect(screen.queryByRole("button", { name: "See all" })).toBeNull();
  expect(
    screen.getByRole("textbox", { name: "Message Second agent" }),
  ).toHaveValue("Keep this draft");
  await user.click(screen.getByRole("button", { name: "Second chat" }));
  const panel = screen.getByRole("dialog", { name: "Ask an agent" });
  expect(panel).toHaveAttribute("aria-modal", "true");
  await waitFor(() =>
    expect(panel.querySelector("[data-conversation-activity]")).toBeVisible(),
  );
  expect(screen.getByText("Hello from the session")).toBeVisible();
  expect(
    screen.getByRole("textbox", { name: "Message Second agent" }),
  ).toBeVisible();
  expect(navigation.open).not.toHaveBeenCalled();

  await user.click(screen.getByRole("button", { name: "Back to Ask" }));
  expect(panel).not.toHaveAttribute("aria-modal");
  expect(screen.getByRole("button", { name: "Second chat" })).toBeVisible();

  await user.click(screen.getByRole("button", { name: "Second chat" }));
  await user.click(screen.getByRole("button", { name: "Chat actions" }));
  expect(navigation.open).not.toHaveBeenCalled();
  expect(
    await screen.findByRole("menuitem", { name: "Copy link" }),
  ).toBeVisible();
  const move = screen.getByRole("menuitem", { name: "Move to workspace" });
  move.focus();
  await user.keyboard("{ArrowRight}");

  await user.click(screen.getByRole("menuitem", { name: "Project workspace" }));
  expect(assign).toHaveBeenCalledWith("second-chat", "workspace");
  expect(navigation.open).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ kind: "conversation", channelId: "second-chat" }),
  );
  expect(screen.queryByRole("button", { name: "Chat actions" })).toBeNull();

  await user.click(screen.getByRole("button", { name: "Ask an agent" }));
  await user.click(screen.getByRole("button", { name: "Start Ask chat" }));
  expect(screen.getByRole("dialog", { name: "Ask an agent" })).toHaveAttribute(
    "aria-modal",
    "true",
  );
  expect(screen.getByRole("button", { name: "Back to Ask" })).toBeVisible();
  expect(navigation.open).toHaveBeenCalledTimes(1);

  await user.click(screen.getByRole("button", { name: "Back to Ask" }));
  await user.click(screen.getByRole("button", { name: "Second chat" }));

  await user.click(screen.getByRole("button", { name: "Chat actions" }));
  await user.click(await screen.findByRole("menuitem", { name: "Copy link" }));
  expect(await navigator.clipboard.readText()).toBe(
    "buzz://channel/second-chat",
  );
  await user.click(screen.getByRole("button", { name: "Chat actions" }));
  await screen.findByRole("menuitem", { name: "Copy link" });
  const sideAction = screen.queryByRole("menuitem", {
    name: "Open chat in side panel",
  });
  expect(sideAction).toBeNull();

  const open = vi.fn(() => true);
  let unregister: (() => void) | undefined;
  act(() => {
    unregister = registerAskSidePane(session, {
      canOpen: (channelId) => channelId === "second-chat",
      open,
    });
  });
  await user.click(
    await screen.findByRole("menuitem", { name: "Open chat in side panel" }),
  );
  expect(open).toHaveBeenCalledExactlyOnceWith("second-chat");
  expect(navigation.open).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("dialog", { name: "Ask an agent" })).toBeNull();
  act(() => unregister?.());
});
