// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ConversationHostServices } from "../../features/conversation/ConversationHost";
import type { ReadFilter, RelayEvent } from "../../features/relay/events";
import type { LiveCallbacks } from "../../features/relay/live";
import { matchesEvent } from "../../features/relay/projection";
import { createRelaySession } from "../../features/relay/session";
import {
  bounds,
  cachedRoster,
  flush,
  keypair,
  message,
  metadata,
  roster,
  threadWindowPage,
} from "../../features/relay/testing";
import { ConversationWorkspace, PageTabs } from "./PageTabs";

const channelId = "example";
const origin = "https://relay.example";
const owners: ReturnType<typeof createRelaySession>[] = [];

afterEach(() => {
  cleanup();
  for (const owner of owners.splice(0)) owner.dispose();
  vi.unstubAllGlobals();
  localStorage.clear();
});

async function setup() {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const relay = keypair();
  const viewer = keypair();
  const author = keypair();
  const scope = `${origin}:${viewer.pubkey}`;
  const oldRoot = message(author, channelId, "Saved root", 1);
  const oldReply = message(author, channelId, "Saved reply", 2, [
    ["e", oldRoot.id, "", "root"],
    ["e", oldRoot.id, "", "reply"],
  ]);
  const newRoot = message(author, channelId, "Confirmed root", 3);
  const relayReply = message(author, channelId, "Reply from relay", 4, [
    ["e", oldRoot.id, "", "root"],
    ["e", oldRoot.id, "", "reply"],
  ]);
  const discovery = [
    roster(relay, channelId, [viewer.pubkey]),
    metadata(relay, channelId, "Example"),
  ];
  const pending: {
    filters: readonly ReadFilter[];
    signal: AbortSignal | undefined;
    answer(events: RelayEvent[]): void;
  }[] = [];
  const query = vi.fn(
    (filters: readonly ReadFilter[], signal?: AbortSignal) => {
      if (
        filters.some(
          (filter) =>
            filter.thread_window ||
            filter.ids?.some((id) => id === oldRoot.id || id === newRoot.id),
        )
      )
        return new Promise<RelayEvent[]>((answer) => {
          // The transport can complete after its caller aborts.
          pending.push({ filters, signal, answer });
        });
      return Promise.resolve(
        discovery.filter((event) =>
          filters.some((filter) => matchesEvent(event, filter)),
        ),
      );
    },
  );
  let traffic!: LiveCallbacks;
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      scope: origin,
      query,
      media: () => undefined,
      subscribe(callbacks) {
        traffic = callbacks;
        return { update() {}, retry() {}, dispose() {} };
      },
    },
    {
      prepared: true,
      readStateFloor: () => newRoot.created_at,
      persistence: {
        roster: cachedRoster(relay.pubkey, discovery),
        read: async () => [
          {
            channelId,
            savedAt: Date.now(),
            profiles: [],
            events: [
              oldRoot,
              oldReply,
              newRoot,
              bounds(relay, channelId, "head", {
                has_more: false,
                next_cursor: null,
              }),
            ],
          },
        ],
        write: async () => {},
        remove: async () => {},
        retain: async () => {},
        clear: async () => {},
        close() {},
      },
    },
  );
  owners.push(owner);
  await owner.restore();
  expect(owner.session.channels.get?.(channelId)?.cached).toBe(true);
  traffic.receive(
    discovery.map((event) =>
      event.kind === 39002
        ? roster(relay, channelId, [viewer.pubkey], event.created_at + 1)
        : metadata(relay, channelId, "Example", event.created_at + 1),
    ),
  );
  expect(owner.session.channels.get?.(channelId)?.cached).toBeUndefined();
  await flush();
  query.mockClear();
  const panels: readonly never[] = [];
  const host = {
    panels: {
      snapshot: () => panels,
      subscribe: () => () => {},
      resolve: () => undefined,
    },
    relay: {
      snapshot: () => connection,
      subscribe: () => () => {},
    },
  } as unknown as ConversationHostServices;
  const connection = {
    status: "ready",
    origin,
    scope,
    viewer: viewer.pubkey,
    session: owner.session,
  };
  const workspace = (root = oldRoot, held = true, binding = scope) => (
    <ConversationWorkspace
      embedded
      id="example-reader"
      label="Example"
      target={{ channelId, threadId: root.id }}
      replyHold={held}
      scope={binding}
      session={owner.session}
      host={host}
    />
  );
  return {
    host,
    scope,
    session: owner.session,
    archive: () =>
      traffic.receive([
        metadata(relay, channelId, "Example", 1_700_000_002, [
          ["archived", "true"],
        ]),
      ]),
    oldRoot,
    newRoot,
    relayReply,
    pending,
    query,
    traffic,
    workspace,
    answerWindow: (filter: ReadFilter, events: readonly RelayEvent[]) =>
      threadWindowPage(
        { relay, scope: origin, viewer: viewer.pubkey },
        filter,
        events,
      ),
  };
}

it.each(["denial", "revocation", "binding change", "unmount"])(
  "reads the saved transcript locally while pending, then removes it on %s",
  async (outcome) => {
    const { oldRoot, pending, query, traffic, workspace } = await setup();
    const page = render(workspace());
    expect(screen.getByText("Saved root")).toBeVisible();
    expect(screen.getByText("Saved reply")).toBeVisible();
    expect(
      screen.getByRole("region", { name: "Thread messages", busy: false }),
    ).toBeInTheDocument();
    await act(flush);
    expect(query).not.toHaveBeenCalled();
    await act(async () => traffic.established(channelId));
    expect(pending).toHaveLength(0);

    if (outcome === "revocation")
      await act(async () => traffic.denied(channelId, "denied"));
    else if (outcome === "binding change")
      page.rerender(workspace(oldRoot, true, "another-viewer"));
    else if (outcome === "unmount") page.unmount();
    else page.rerender(<p>Access denied</p>);

    expect(screen.queryByText("Saved reply")).not.toBeInTheDocument();
    await act(flush);
    expect(pending).toHaveLength(0);
  },
);

it("refreshes the confirmed thread and shows its resumed rows on a held reopening", async () => {
  const { oldRoot, pending, query, relayReply, workspace, answerWindow } =
    await setup();
  const page = render(workspace());
  expect(screen.getByText("Saved reply")).toBeVisible();
  page.rerender(workspace(oldRoot, false));

  await waitFor(() => expect(pending).toHaveLength(1));
  expect(pending[0]?.filters[0]?.ids).toEqual([oldRoot.id]);
  await act(async () => pending[0]?.answer([oldRoot]));
  await waitFor(() => expect(pending).toHaveLength(2));
  const read = pending[1];
  const filter = read?.filters[0];
  expect(filter?.["#e"]).toEqual([oldRoot.id]);
  if (!read || !filter) throw new Error("The thread window was not requested");
  await act(async () =>
    read.answer(await answerWindow(filter, [oldRoot, relayReply])),
  );
  expect(await screen.findByText("Reply from relay")).toBeVisible();
  expect(screen.queryByText("Saved reply")).not.toBeInTheDocument();
  expect(pending).toHaveLength(2);

  page.rerender(<p>Closed</p>);
  await act(flush);
  query.mockClear();
  page.rerender(workspace());
  expect(
    screen.getByRole("region", { name: "Thread messages", busy: false }),
  ).toHaveTextContent("Reply from relay");
  await act(flush);
  expect(query).not.toHaveBeenCalled();
});

it.each(["same target", "moved target"])(
  "reads only the confirmed thread on release to the %s and aborts on close",
  async (outcome) => {
    const { oldRoot, newRoot, pending, query, workspace } = await setup();
    const page = render(workspace());
    expect(screen.getByText("Saved reply")).toBeVisible();
    await act(flush);
    expect(query).not.toHaveBeenCalled();

    const confirmed = outcome === "moved target" ? newRoot : oldRoot;
    page.rerender(workspace(confirmed, false));
    if (confirmed === newRoot)
      expect(screen.queryByText("Saved reply")).not.toBeInTheDocument();
    await waitFor(() => expect(pending).toHaveLength(1));
    const [read] = pending;
    expect(read?.filters[0]?.ids).toEqual([confirmed.id]);

    page.rerender(<p>Closed</p>);
    expect(read?.signal?.aborted).toBe(true);
    await act(async () => read?.answer([confirmed]));
    expect(pending).toHaveLength(1);
    expect(screen.queryByText(confirmed.content)).not.toBeInTheDocument();
  },
);

it("does not request a preview thread archived while the page was away", async () => {
  const { host, scope, session, archive, oldRoot, pending } = await setup();
  const target = { channelId, threadId: oldRoot.id };
  const view = (
    <PageTabs
      id="preview"
      session={session}
      scope={scope}
      label="Results"
      host={host}
      dismissArchivedPreview
    >
      {(open, _close, isOpen) => (
        <button type="button" onClick={() => open(target)}>
          {isOpen(target) ? "Open thread" : "Preview thread"}
        </button>
      )}
    </PageTabs>
  );
  const page = render(view);
  act(() => screen.getByRole("button", { name: "Preview thread" }).click());
  await waitFor(() => expect(pending).toHaveLength(1));
  page.rerender(null);
  await act(flush);
  act(archive);
  expect(session.channels.get?.(channelId)?.archived).toBe(true);
  page.rerender(view);
  await act(flush);
  expect(screen.getByRole("button", { name: "Preview thread" })).toBeVisible();
  expect(pending).toHaveLength(1);
});
