// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { AdoptExistingAgent } from "../../features/agents/adopt-existing-agent";
import { agentAvatars } from "../../features/agents/avatar-packs";
import userEvent from "@testing-library/user-event";
import type { RegisteredPanel } from "../../features/panels/service";
import type { ReactNode } from "react";
import { composerDOMFixture } from "../../features/messages/composer-testing";
import { createAgentChoices } from "../../features/agents/choices";
import { createAgentLibrary } from "../../features/agents/library";
import { localAgentsFixture } from "../../features/agents/local-testing";
import type { Agents } from "../../features/agents/service";
import type { ConversationHostServices } from "../../features/conversation/ConversationHost";
import {
  createNavigationController,
  type Navigation,
} from "../../features/navigation/controller";
import { createMemoryHistory } from "../../features/navigation/history";
import type { PageNavigation } from "../../features/navigation/service";
import type { RelayData, RelaySnapshot } from "../../features/relay/service";
import { createRelaySession } from "../../features/relay/session";
import {
  keypair,
  message,
  summary,
  bounds,
  metadata,
  roster,
  signed,
} from "../../features/relay/testing";
import type { RelayEvent } from "../../features/relay/events";
import {
  chooseDefaultAgent,
  clearDefaultAgent,
  setDefaultAgent,
} from "../../features/solo/default-agent";
import { setThreadPlacementPreference } from "../../features/messages/thread-preferences";
import { readView, writeView } from "../../shared/view-state";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import { providerNamed } from "../../features/agents/provider-name";
import { SOLO_LABEL } from "../../features/solo/labels";
import { rememberFirstAgent } from "./FirstAgentWelcome";
import type { OwnerWelcome } from "./owner-welcome";
import { welcomedChat } from "./chat";
import { PinnedBestie } from "./PinnedBestie";
import { bestieInlineTarget, bestieRoute, bestieThreadTarget } from "./routes";
import { BestieNavigationProvider } from "../../app/shell/BestieNavigation";
import { useBestieConversation } from "../../app/shell/bestie-context";
import type { RegisteredPage } from "../../features/pages/service";

// jsdom has no virtualized layout. Keep the real rows, thread reader and React
// lifecycle; model only Virtua's imperative layout boundary, not scroll behavior.
vi.mock("virtua", async () => {
  const { forwardRef, useImperativeHandle } = await import("react");
  return {
    Virtualizer: forwardRef(function Virtualizer(
      {
        children,
        data = [],
      }: {
        children: ReactNode | ((row: unknown, index: number) => ReactNode);
        data?: readonly unknown[];
      },
      ref,
    ) {
      useImperativeHandle(ref, () => ({
        cache: undefined,
        findItemIndex: () => 0,
        getItemOffset: () => 0,
        scrollOffset: 0,
        scrollSize: 0,
        viewportSize: 0,
        scrollTo() {},
        scrollToIndex() {},
      }));
      return (
        <div>
          {typeof children === "function" ? data.map(children) : children}
        </div>
      );
    }),
  };
});

/** The navigation Bestie hands its Members dialog. */
const membersDialog = vi.hoisted(() => ({
  onOpenMessage: undefined as ((link: string) => boolean) | undefined,
}));
vi.mock("../channels/ChannelMembersDialog", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../channels/ChannelMembersDialog")>();
  return {
    ...actual,
    ChannelMembersDialog(
      props: Parameters<typeof actual.ChannelMembersDialog>[0],
    ) {
      membersDialog.onOpenMessage = props.onOpenMessage;
      return <actual.ChannelMembersDialog {...props} />;
    },
  };
});

composerDOMFixture();
const disposals: (() => void)[] = [];
afterEach(() => {
  cleanup();
  for (const dispose of disposals.splice(0)) dispose();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
});
const pollen = "b".repeat(64),
  fizz = "c".repeat(64),
  libraryOnly = "e".repeat(64);
const pollenArtwork = agentAvatars[0];
if (!pollenArtwork) throw new Error("Fixture needs bundled agent artwork");
const { url: pollenPicture, preview: pollenPreview } = pollenArtwork;
const pollenDM = "11111111-1111-4111-8111-111111111111";
const pollenSolo = "55555555-5555-4555-8555-555555555555";
const fizzDM = "22222222-2222-4222-8222-222222222222";
const libraryDM = "33333333-3333-4333-8333-333333333333";
const empty: readonly never[] = [];
const slow = { timeout: 5_000 };
const contribution = { snapshot: () => empty, subscribe: () => () => {} };
const extensions = { tools: contribution, inline: contribution };
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
/** The provider's side of a Solo claim's onboarding: it applies the owner's
 * signed command messages, from any device, and reports the result. */
function soloProvider() {
  const order = ["AVATAR", "CHANNELS", "INVITE"];
  const state = {
    status: "ACTIVE" as "ACTIVE" | "COMPLETED" | "OPTED_OUT",
    revision: 1,
    answered: [] as string[],
  };
  const posted: {
    channelId: string;
    text: string;
    mentions: readonly string[];
    tags: readonly (readonly string[])[];
  }[] = [];
  let held: (() => void)[] | undefined;
  const apply = (tags: readonly (readonly string[])[]) => {
    const [, action, step] = tags.find(([name]) => name === "onboarding") ?? [];
    if (state.status !== "ACTIVE") return;
    if (action === "stop") state.status = "OPTED_OUT";
    else if ((action === "skip" || action === "done") && step)
      state.answered.push(step);
    state.revision += 1;
    if (order.every((item) => state.answered.includes(item)))
      state.status = "COMPLETED";
  };
  return {
    posted,
    apply,
    hold() {
      held = [];
    },
    release() {
      const pending = held ?? [];
      held = undefined;
      for (const run of pending) run();
    },
    receive(message: (typeof posted)[number]) {
      posted.push(message);
      if (held) held.push(() => apply(message.tags));
      else apply(message.tags);
    },
    progress() {
      const next = order.find((step) => !state.answered.includes(step));
      return {
        status: state.status,
        revision: state.revision,
        ...(next ? { next } : {}),
      };
    },
  };
}

async function fixture({
  failed = false,
  localFailed = false,
  hold = false,
  existing = false,
  badRoster = false,
  archived = false,
  withReply = false,
  hasOlder = false,
  hosted = false,
  provenance,
  unfinished = false,
  solo = false,
  account,
}: {
  failed?: boolean;
  localFailed?: boolean;
  hold?: boolean;
  existing?: boolean;
  badRoster?: boolean;
  archived?: boolean;
  withReply?: boolean;
  hasOlder?: boolean;
  hosted?: boolean;
  /** The hosted type's provenance answer, when it has one. */
  provenance?: (input: { pubkey: string; community: string }) => boolean;
  unfinished?: boolean;
  solo?: boolean;
  account?: {
    read(): Promise<string | null>;
    write(agent: string | null): Promise<void>;
  };
} = {}) {
  // jsdom has no native scrolling; thread reveals still use this DOM boundary.
  HTMLElement.prototype.scrollIntoView = vi.fn();
  // The timeline waits for a measurable host before mounting its virtualizer.
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const viewer = keypair(),
    relayKey = keypair();
  const scope = `https://test.example:${viewer.pubkey}`;
  const discovery = new Map<string, RelayEvent[]>();
  function dm(
    agent: string,
    id = agent === pollen ? pollenDM : agent === fizz ? fizzDM : libraryDM,
    tags: readonly string[][] = [],
  ) {
    discovery.set(id, [
      metadata(
        relayKey,
        id,
        agent === pollen ? "Pollen" : agent === fizz ? "Fizz" : "Library only",
        undefined,
        [["t", "dm"], ...tags],
      ),
      roster(relayKey, id, [viewer.pubkey, badRoster ? libraryOnly : agent]),
    ]);
    return id;
  }
  const root = message(viewer, pollenDM, "Are you there?", 1_700_000_000);
  const response = message(
    keypair(),
    pollenDM,
    "Yep, here. What’s up?",
    1_700_000_001,
    [["e", root.id, "", "reply"]],
  );
  const gate = deferred();
  const olderGate = deferred();
  const olderStarted = vi.fn();
  disposals.push(olderGate.resolve);
  if (existing) dm(pollen);
  const open = vi.fn(async (keys: readonly string[], _signal: AbortSignal) => {
    if (hold && keys[0] === pollen) await gate.promise;
    const key = keys[0];
    if (!key) throw new Error("Fixture needs an exact recipient");
    return dm(key);
  });
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relayKey.pubkey,
      ...(archived ? { archiveAuthority: relayKey.pubkey } : {}),
      scope: "https://test.example",
      media: () => undefined,
      query: async (filters) => {
        if (archived && filters.some((filter) => filter.kinds?.includes(13535)))
          return [
            signed(relayKey, {
              kind: 13535,
              created_at: 1_700_000_000,
              content: "",
              tags: [["-"], ["p", pollen]],
            }),
          ];
        if (
          filters.some((f) =>
            f.kinds?.some((kind) => kind === 39000 || kind === 39002),
          )
        ) {
          const wanted = filters.flatMap((filter) => filter["#d"] ?? []);
          const kinds = filters.flatMap((filter) => filter.kinds ?? []);
          const everything = [...discovery.values()].flat();
          return wanted.length
            ? everything.filter(
                (event) =>
                  kinds.includes(event.kind) &&
                  event.tags.some(
                    ([name, value]) =>
                      name === "d" && wanted.includes(value ?? ""),
                  ),
              )
            : everything;
        }
        const history = filters.find((filter) => filter.top_level);
        if (history?.before_id) {
          olderStarted();
          if (hasOlder) await olderGate.promise;
          return [
            bounds(
              relayKey,
              pollenDM,
              `${history.until}:${history.before_id}`,
              {
                has_more: false,
                next_cursor: null,
              },
            ),
          ];
        }
        if (withReply && history)
          return [
            root,
            summary(relayKey, pollenDM, root.id, {
              reply_count: 1,
              participants: [response.pubkey],
            }),
            bounds(relayKey, pollenDM, "head", {
              has_more: hasOlder,
              next_cursor: hasOlder
                ? { created_at: root.created_at, id: root.id }
                : null,
            }),
          ];
        if (
          withReply &&
          filters.some(
            (f) => f.ids?.includes(root.id) || f["#e"]?.includes(root.id),
          )
        )
          return [root, response];
        if (history)
          return [
            bounds(relayKey, history["#h"]?.[0] ?? pollenDM, "head", {
              has_more: false,
              next_cursor: null,
            }),
          ];
        return [];
      },
      openDirectMessage: open,
      ...(account && {
        readMainAgent: account.read,
        writeMainAgent: account.write,
      }),
      writer: {
        kinds: [9, 9000],
        sign: async (event) => signed(viewer, event),
        publish: async () => {},
      },
    },
    { outboxStorage: { load: () => [], save() {} } },
  );
  let unavailable = failed;
  const read = vi.fn(async () => {
    if (unavailable) throw new Error("Fixture inventory unavailable");
    return {
      definitions: [],
      identities: [{ pubkey: libraryOnly, name: "Library only" }],
    };
  });
  const library = createAgentLibrary(read);
  const native = localAgentsFixture(
    [
      {
        pubkey: pollen,
        name: "Pollen",
        picture: pollenPicture,
        owner: viewer.pubkey,
        relayUrl: "wss://test.example",
      },
      {
        pubkey: fizz,
        name: "Fizz",
        owner: viewer.pubkey,
        relayUrl: "wss://test.example",
      },
    ],
    localFailed ? "error" : "ready",
  );
  if (localFailed)
    native.set({ status: "error", error: "Local agents unavailable" });
  const lifetime = new AbortController();
  const choices = createAgentChoices({
    scope,
    library: library.queries,
    native,
    ...(archived ? { archives: owner.session.archives } : {}),
    signal: lifetime.signal,
  });
  await choices.refresh();
  let ineligibleSnapshot: ReturnType<typeof choices.snapshot> | undefined;
  const hidden = new Set<string>();
  let filtered: { base: unknown; key: string; value: unknown } | undefined;
  const agentChoices = {
    ...choices,
    snapshot: () => {
      const current = ineligibleSnapshot ?? choices.snapshot();
      if (!hidden.size) return current;
      const key = [...hidden].join();
      if (filtered?.base !== current || filtered.key !== key)
        filtered = {
          base: current,
          key,
          value: {
            ...current,
            selectable: current.selectable.filter(
              (choice) => !hidden.has(choice.pubkey),
            ),
          },
        };
      return filtered.value as typeof current;
    },
  };
  native.onRefresh(() => native.set({ status: "ready" }));
  disposals.push(() => {
    lifetime.abort();
    library.dispose();
    owner.dispose();
  });
  const send = vi.fn<typeof owner.session.messages.send>(() => "d".repeat(64));
  const resumeStart = vi.fn<typeof owner.session.channelWrites.resumeStart>(
    () => undefined,
  );
  const start = vi.fn(
    (id: string, name: string, members: readonly string[]) => {
      discovery.set(id, [
        metadata(relayKey, id, name, undefined, [
          ["t", "stream"],
          ["t", SOLO_LABEL],
          ["private"],
        ]),
        roster(relayKey, id, [viewer.pubkey, ...members]),
      ]);
      return {
        create: "",
        ready: owner.session.channels.resolve?.([id]) ?? Promise.resolve(),
      };
    },
  ) as unknown as typeof owner.session.channelWrites.start;
  let channelListOverride:
    | ReturnType<typeof owner.session.channels.list>
    | undefined;
  const listListeners = new Set<() => void>();
  const session = {
    ...owner.session,
    channels: {
      ...owner.session.channels,
      list: () => channelListOverride ?? owner.session.channels.list(),
      subscribeList(listener: () => void) {
        listListeners.add(listener);
        const off = owner.session.channels.subscribeList(listener);
        return () => {
          listListeners.delete(listener);
          off();
        };
      },
    },
    agentChoices,
    messages: {
      ...owner.session.messages,
      send,
      sendTagged: (...args: Parameters<typeof sendTagged>) =>
        sendTagged(...args),
    },
    channelWrites: { ...owner.session.channelWrites, start, resumeStart },
  };
  let snapshot = {
    status: "ready" as const,
    generation: 1,
    scope,
    origin: "https://test.example",
    viewer: viewer.pubkey,
    session,
  } as RelaySnapshot;
  const relayListeners = new Set<() => void>();
  const retryConnection = vi.fn();
  const relay: RelayData = {
    snapshot: () => snapshot,
    subscribe(listener) {
      relayListeners.add(listener);
      return () => relayListeners.delete(listener);
    },
    retry() {},
    tryAgain: retryConnection,
    disconnect() {},
    async clearCache() {},
  };
  const controller = createNavigationController(
    createMemoryHistory({
      version: 1,
      kind: "page",
      pluginId: "buzz.bestie",
      pageId: "bestie",
    }),
  );
  disposals.push(controller.dispose);
  const navigator = controller.navigation;
  let panels: readonly RegisteredPanel[] = [];
  const panelListeners = new Set<() => void>();
  const host = {
    relay,
    panels: {
      snapshot: () => panels,
      subscribe: (listener: () => void) => {
        panelListeners.add(listener);
        return () => panelListeners.delete(listener);
      },
      resolve: (target: string) =>
        panels.find((panel) => panel.matches(target)),
    },
    navigation: { open: vi.fn() },
  } as unknown as ConversationHostServices;
  const enqueue = vi.fn<OwnerWelcome["enqueue"]>(
    async ({ pubkey, channel, solo: id }) => ({
      agent: pubkey,
      ...(channel ? { channel } : {}),
      ...(id ? { solo: id } : {}),
      state: "pending",
    }),
  );
  const reserveSolo = vi.fn<NonNullable<OwnerWelcome["reserveSolo"]>>(
    async ({ pubkey }) => ({ agent: pubkey, solo: pollenSolo }),
  );
  const provider = soloProvider();
  const claim = vi.fn<OwnerWelcome["claim"]>(async () =>
    solo
      ? {
          agent: pollen,
          solo: pollenSolo,
          state: "SENT",
          onboarding: provider.progress(),
        }
      : undefined,
  );
  const sendTagged = vi.fn(
    (
      channelId: string,
      text: string,
      mentions: readonly string[],
      tags: readonly (readonly string[])[],
    ) => {
      provider.receive({ channelId, text, mentions, tags });
      return "c".repeat(64);
    },
  );
  const hostedTypes = [
    {
      key: "test/hosted",
      remote: {
        welcome: {
          claim,
          enqueue,
          ...(solo ? { reserveSolo } : {}),
        },
        ...(provenance ? { provenance } : {}),
      },
    },
  ];
  const hostedAgents = new Map(
    [pollen, fizz].map((pubkey) => [
      pubkey,
      {
        pubkey,
        type: "test/hosted",
        relay: "wss://test.example",
        ...(unfinished ? { unfinished: true } : {}),
      },
    ]),
  );
  const agents = {
    subscribe: () => () => {},
    snapshot: () => undefined,
    types: () => (hosted ? hostedTypes : empty),
    find: (pubkey: string) => (hosted ? hostedAgents.get(pubkey) : undefined),
  } as unknown as Agents;
  return {
    enqueue,
    claim,
    provider,
    reserveSolo,
    start,
    resumeStart,
    addDM: dm,
    setChannelList(next: ReturnType<typeof owner.session.channels.list>) {
      channelListOverride = next;
    },
    relayRoster(id: string, members: readonly string[]) {
      discovery.set(id, [
        ...(discovery.get(id) ?? []).filter((event) => event.kind !== 39002),
        roster(relayKey, id, [viewer.pubkey, ...members], 1_700_000_100),
      ]);
    },
    changeRoster(id: string, members: readonly string[]) {
      const list = owner.session.channels.list();
      channelListOverride = {
        ...list,
        channels: list.channels.map((channel) =>
          channel.id === id ? { ...channel, members } : channel,
        ),
      };
      for (const listener of listListeners) listener();
    },
    setPanels(next: readonly RegisteredPanel[]) {
      panels = next;
      for (const listener of panelListeners) listener();
    },
    viewer: viewer.pubkey,
    scope,
    session,
    relay,
    send,
    read,
    open,
    gate,
    olderGate,
    olderStarted,
    native,
    navigator,
    hide: (pubkey: string) => hidden.add(pubkey),
    reveal: (pubkey: string) => hidden.delete(pubkey),
    makePollenIneligible() {
      const current = choices.snapshot();
      ineligibleSnapshot = {
        ...current,
        selectable: current.selectable.filter(
          (choice) => choice.pubkey !== pollen,
        ),
      };
    },
    retryConnection,
    updateRelay(patch: Partial<RelaySnapshot>) {
      snapshot = { ...snapshot, ...patch } as RelaySnapshot;
      for (const listener of relayListeners) listener();
    },
    recover: () => {
      unavailable = false;
    },
    choose: (pubkey: string) => setDefaultAgent(scope, pubkey),
    element: ({
      renderedNavigator = navigator,
      navigation,
    }: {
      renderedNavigator?: Navigation | undefined;
      navigation?: PageNavigation | undefined;
    } = {}) => (
      <ToastProvider>
        <PinnedBestie
          relay={relay}
          host={host}
          extensions={extensions}
          navigator={renderedNavigator}
          agents={agents}
          navigation={navigation}
        />
      </ToastProvider>
    ),
    rootId: root.id,
    mount: () =>
      render(
        <ToastProvider>
          <PinnedBestie
            relay={relay}
            host={host}
            extensions={extensions}
            navigator={navigator}
            agents={agents}
          />
        </ToastProvider>,
        { reactStrictMode: true },
      ),
  };
}

it("opens the actual verified DM and sends plain text without a seeded removable mention", async () => {
  const f = await fixture();
  rememberFirstAgent(f.scope, pollen);
  f.choose(pollen);
  const user = userEvent.setup();
  const view = f.mount();
  const input = await screen.findByRole("textbox", { name: "Message Pollen" });
  expect(f.open).toHaveBeenCalledWith(
    [pollen],
    expect.any(AbortSignal),
    undefined,
  );
  expect(
    f.session.channels.list().channels.find((c) => c.id === pollenDM),
  ).toMatchObject({
    channelType: "dm",
    members: expect.arrayContaining([pollen]),
  });
  const welcome = await screen.findByRole("article", {
    name: "Welcome to Buzz",
  });
  expect(welcome).toHaveTextContent(
    "Ask away, or tell me what you’d like to work on.",
  );
  expect(within(welcome).getByText("Pollen")).toBeVisible();
  expect(
    within(welcome).getByRole("heading", { name: "Welcome to Buzz!" }),
  ).toBeVisible();
  expect(
    within(welcome)
      .getByRole("img", { name: "Pollen avatar" })
      .querySelector("img"),
  ).toHaveAttribute("src", pollenPreview);
  expect(
    within(welcome).queryByText(/Local welcome|not a sent message/),
  ).not.toBeInTheDocument();
  expect(within(welcome).queryByRole("button")).not.toBeInTheDocument();
  expect(screen.queryByText("No messages yet.")).not.toBeInTheDocument();
  expect(f.send).not.toHaveBeenCalled();
  expect(f.session.channels.window(pollenDM).rows).toHaveLength(0);
  expect(input).not.toHaveTextContent("@Pollen");
  expect(
    screen.queryByRole("button", { name: /Remove mention/ }),
  ).not.toBeInTheDocument();
  await user.type(input, "Morning");
  await user.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() =>
    expect(f.send).toHaveBeenCalledWith(pollenDM, "Morning", [], []),
  );
  expect(
    screen.getByRole("article", { name: "Welcome to Buzz" }),
  ).toBeVisible();
  view.unmount();
  f.mount();
  expect(
    await screen.findByRole("article", { name: "Welcome to Buzz" }),
  ).toBeVisible();
  expect(f.send).toHaveBeenCalledTimes(1);
  act(() => f.choose(fizz));
  await screen.findByRole("textbox", { name: "Message Fizz" });
  expect(
    screen.queryByRole("article", { name: "Welcome to Buzz" }),
  ).not.toBeInTheDocument();
  act(() => f.choose(pollen));
  expect(
    await screen.findByRole("textbox", { name: "Message Pollen" }),
  ).not.toHaveTextContent("@Pollen");
  expect(
    screen.queryByRole("button", { name: /Remove mention/ }),
  ).not.toBeInTheDocument();
});

it("shows the local welcome only at known history start and keeps real history intact", async () => {
  const f = await fixture({ existing: true, withReply: true, hasOlder: true });
  rememberFirstAgent(f.scope, pollen);
  f.choose(pollen);
  f.mount();
  try {
    // Main fills a short viewport automatically. Hold that real session read
    // so the assertion observes pending history, not a race with its response.
    await waitFor(() => expect(f.olderStarted).toHaveBeenCalledOnce());
    expect(await screen.findByText("Are you there?")).toBeVisible();
    expect(
      screen.queryByRole("article", { name: "Welcome to Buzz" }),
    ).not.toBeInTheDocument();
    await act(async () => f.olderGate.resolve());
    expect(
      await screen.findByRole("article", { name: "Welcome to Buzz" }),
    ).toBeVisible();
    expect(screen.getByText("Are you there?")).toBeVisible();
    expect(f.send).not.toHaveBeenCalled();
  } finally {
    f.olderGate.resolve();
  }
});

describe("a first hosted agent", () => {
  const welcomed = `bestie-owner-welcome.v2:${pollen}`;
  async function hostedFirst() {
    const f = await fixture({ hosted: true });
    rememberFirstAgent(f.scope, pollen);
    f.choose(pollen);
    return f;
  }

  describe("whose provider reserves the owner's Solo", () => {
    it("makes it before the owner types and has the provider greet there, not in a DM", async () => {
      const f = await fixture({ hosted: true, solo: true });
      rememberFirstAgent(f.scope, pollen);
      f.choose(pollen);
      f.mount();
      await screen.findByRole("textbox", { name: "Message Pollen" }, slow);
      expect(f.start).toHaveBeenCalledExactlyOnceWith(
        pollenSolo,
        "Getting started",
        [pollen],
        undefined,
        true,
      );
      expect(f.open).not.toHaveBeenCalled();
      expect(f.enqueue).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          pubkey: pollen,
          community: "wss://test.example",
          solo: pollenSolo,
        }),
      );
      expect(f.enqueue.mock.calls[0]?.[0]).not.toHaveProperty("channel");
      expect(f.send).not.toHaveBeenCalled();
      expect(readView(f.scope, welcomed, null)).toBe(pollenSolo);
    });

    it("reopens the same Solo after a restart, without making a second", async () => {
      const f = await fixture({ hosted: true, solo: true });
      rememberFirstAgent(f.scope, pollen);
      f.choose(pollen);
      f.mount();
      await screen.findByRole("textbox", { name: "Message Pollen" }, slow);
      cleanup();
      f.mount();
      await screen.findByRole("textbox", { name: "Message Pollen" }, slow);
      expect(f.start).toHaveBeenCalledOnce();
      expect(f.open).not.toHaveBeenCalled();
    });

    describe("its optional setup", () => {
      async function mounted() {
        const f = await fixture({ hosted: true, solo: true });
        rememberFirstAgent(f.scope, pollen);
        f.choose(pollen);
        f.mount();
        await screen.findByRole("textbox", { name: "Message Pollen" }, slow);
        await screen.findByRole("region", { name: "Set up Buzz" }, slow);
        return f;
      }
      const focus = () =>
        act(() => void window.dispatchEvent(new Event("focus")));

      it("posts exactly the signed owner message for a press, shows the next step only once the provider does, and posts nothing unpressed", async () => {
        const f = await mounted();
        expect(f.provider.posted).toEqual([]);

        await userEvent.click(
          screen.getByRole("button", { name: "Skip the avatar step" }),
        );

        expect(f.provider.posted).toEqual([
          {
            channelId: pollenSolo,
            text: "Skip the avatar step.",
            mentions: [pollen],
            tags: [["onboarding", "skip", "AVATAR"]],
          },
        ]);
        expect(
          await screen.findByRole(
            "button",
            { name: "Skip the channels step" },
            slow,
          ),
        ).toBeVisible();
        expect(f.provider.posted).toHaveLength(1);
      });

      it("keeps the strip pending while the provider has not applied the command", async () => {
        const f = await mounted();
        f.provider.hold();
        await userEvent.click(screen.getByRole("button", { name: "Later" }));

        await act(() => new Promise((resolve) => setTimeout(resolve, 2_500)));
        const strip = screen.getByRole("region", { name: "Set up Buzz" });
        expect(within(strip).getByRole("status")).toHaveTextContent("Saving…");
        expect(
          within(strip).getByRole("button", { name: "Skip the avatar step" }),
        ).toBeDisabled();

        f.provider.release();
        await waitFor(
          () =>
            expect(within(strip).queryByRole("status")).not.toBeInTheDocument(),
          slow,
        );
        expect(f.provider.posted).toHaveLength(1);
      });

      it("follows the provider across devices: a step answered or setup stopped elsewhere shows here on focus", async () => {
        const f = await mounted();

        f.provider.apply([["onboarding", "skip", "AVATAR"]]);
        focus();
        await screen.findByRole(
          "button",
          { name: "Skip the channels step" },
          slow,
        );

        f.provider.apply([["onboarding", "stop"]]);
        focus();
        await waitFor(
          () =>
            expect(
              screen.queryByRole("region", { name: "Set up Buzz" }),
            ).not.toBeInTheDocument(),
          slow,
        );
        expect(f.provider.posted).toEqual([]);
      });

      it("previews a public channel only when asked, and the preview opens as an ordinary conversation target", async () => {
        const f = await fixture({ hosted: true, solo: true });
        rememberFirstAgent(f.scope, pollen);
        f.choose(pollen);
        f.provider.apply([["onboarding", "skip", "AVATAR"]]);
        const announcements = {
          id: "66666666-6666-4666-8666-666666666666",
          name: "announcements",
          channelType: "stream" as const,
          readOnly: true as const,
        };
        const realGet = f.session.channels.get?.bind(f.session.channels);
        Object.assign(f.session.channels, {
          searchPublic: async () => ({
            channels: [announcements],
            partial: false,
          }),
          matchPublic: () => [announcements],
          get: (id: string) =>
            id === announcements.id ? announcements : realGet?.(id),
        });
        const open = vi.fn(f.navigator.open);
        render(f.element({ renderedNavigator: { ...f.navigator, open } }));
        const setup = await screen.findByRole(
          "region",
          { name: "Set up Buzz" },
          slow,
        );
        await userEvent.click(
          await within(setup).findByRole("button", { name: "Search channels" }),
        );
        await userEvent.type(
          within(setup).getByRole("searchbox", {
            name: "Search public channels",
          }),
          "ann",
        );
        expect(open).not.toHaveBeenCalled();
        await userEvent.click(
          await within(setup).findByRole("button", {
            name: "Preview #announcements",
          }),
        );
        expect(open).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            kind: "conversation",
            channelId: announcements.id,
          }),
        );
        expect(f.provider.posted).toEqual([]);
      });

      it("hands over to the invite settings only once confirmed, leaves the step open, and completes it on the explicit done message", async () => {
        const f = await fixture({ hosted: true, solo: true });
        rememberFirstAgent(f.scope, pollen);
        f.choose(pollen);
        f.provider.apply([["onboarding", "skip", "AVATAR"]]);
        f.provider.apply([["onboarding", "skip", "CHANNELS"]]);
        const open = vi.fn(f.navigator.open);
        render(f.element({ renderedNavigator: { ...f.navigator, open } }));
        const setup = await screen.findByRole(
          "region",
          { name: "Set up Buzz" },
          slow,
        );

        expect(
          await within(setup).findByRole("button", {
            name: "I’m done inviting",
          }),
        ).toBeVisible();
        cleanup();
        render(f.element({ renderedNavigator: { ...f.navigator, open } }));
        const remounted = await screen.findByRole(
          "region",
          { name: "Set up Buzz" },
          slow,
        );
        await within(remounted).findByRole("button", {
          name: "I’m done inviting",
        });
        expect(f.provider.posted).toEqual([]);
        await userEvent.click(
          await within(remounted).findByRole("button", {
            name: "Invite teammates",
          }),
        );
        await screen.findByRole("alertdialog");
        expect(open).not.toHaveBeenCalled();
        await userEvent.click(
          screen.getByRole("button", { name: "Open invite settings" }),
        );
        expect(open).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            kind: "settings",
            section: "buzz.moderation/membership",
          }),
        );
        expect(f.provider.posted).toEqual([]);
        expect(f.provider.progress().next).toBe("INVITE");
        expect(
          within(remounted).getByRole("button", {
            name: "Skip the invite step",
          }),
        ).toBeVisible();

        await userEvent.click(
          within(remounted).getByRole("button", { name: "I’m done inviting" }),
        );
        expect(f.provider.posted).toEqual([
          {
            channelId: pollenSolo,
            text: "I'm done inviting.",
            mentions: [pollen],
            tags: [["onboarding", "done", "INVITE"]],
          },
        ]);
        await waitFor(
          () =>
            expect(
              screen.queryByRole("region", { name: "Set up Buzz" }),
            ).not.toBeInTheDocument(),
          slow,
        );
      });

      it("ends the strip when onboarding completes, and writes no device-local setup key", async () => {
        const f = await mounted();
        for (const step of ["AVATAR", "CHANNELS", "INVITE"])
          f.provider.apply([["onboarding", "skip", step]]);
        focus();
        await waitFor(
          () =>
            expect(
              screen.queryByRole("region", { name: "Set up Buzz" }),
            ).not.toBeInTheDocument(),
          slow,
        );
        expect(
          Object.keys(localStorage).filter((key) =>
            key.includes("owner-setup"),
          ),
        ).toEqual([]);
      });
    });

    it("checks the Solo against the claim and the relay's roster each time it opens, and falls back to the DM when either no longer holds", async () => {
      const f = await fixture({ hosted: true, solo: true });
      rememberFirstAgent(f.scope, pollen);
      f.choose(pollen);
      f.mount();
      await screen.findByRole("textbox", { name: "Message Pollen" }, slow);
      expect(f.claim).toHaveBeenCalled();
      cleanup();

      f.claim.mockResolvedValue({
        agent: fizz,
        solo: pollenSolo,
        state: "SENT",
      });
      f.mount();
      await screen.findByRole("textbox", { name: "Message Pollen" }, slow);
      await waitFor(() => expect(f.open).toHaveBeenCalled());
      expect(readView(f.scope, welcomed, null)).not.toBe(pollenSolo);
    });

    it("stops treating the Solo as Bestie when its roster gains a member", async () => {
      const f = await fixture({ hosted: true, solo: true });
      rememberFirstAgent(f.scope, pollen);
      f.choose(pollen);
      f.mount();
      await screen.findByRole("textbox", { name: "Message Pollen" }, slow);
      f.relayRoster(pollenSolo, [pollen, fizz]);
      act(() => window.dispatchEvent(new Event("focus")));
      await waitFor(() =>
        expect(readView(f.scope, welcomed, null)).not.toBe(pollenSolo),
      );
    });

    it("keeps its own welcome retryable when the receipt can't be saved, then greets once on a later visit", async () => {
      const f = await fixture({ hosted: true, solo: true });
      rememberFirstAgent(f.scope, pollen);
      f.choose(pollen);
      const set = Storage.prototype.setItem;
      const full = vi
        .spyOn(Storage.prototype, "setItem")
        .mockImplementation(function (this: Storage, key, value) {
          if (key.includes("bestie-owner-welcome")) throw new Error("full");
          return set.call(this, key, value);
        });
      f.mount();
      expect(
        await screen.findByRole("button", { name: "Try again" }, slow),
      ).toBeVisible();
      expect(f.open).not.toHaveBeenCalled();
      expect(readView(f.scope, welcomed, null)).toBeNull();
      full.mockRestore();
      await userEvent.click(screen.getByRole("button", { name: "Try again" }));
      await screen.findByRole("textbox", { name: "Message Pollen" }, slow);
      expect(readView(f.scope, welcomed, null)).toBe(pollenSolo);
      expect(f.start).toHaveBeenCalledOnce();
      expect(f.open).not.toHaveBeenCalled();
      cleanup();
      f.mount();
      await screen.findByRole("textbox", { name: "Message Pollen" }, slow);
      expect(f.start).toHaveBeenCalledOnce();
      expect(f.enqueue.mock.calls.every(([input]) => "solo" in input)).toBe(
        true,
      );
    });

    it("keeps the DM welcome out of the Solo, even when the owner reselects Bestie meanwhile", async () => {
      const f = await fixture({ hosted: true, solo: true });
      rememberFirstAgent(f.scope, pollen);
      await chooseDefaultAgent(f.session, f.scope, pollen);
      f.mount();
      await screen.findByRole("textbox", { name: "Message Pollen" }, slow);
      await act(async () => {
        await chooseDefaultAgent(f.session, f.scope, libraryOnly);
        await chooseDefaultAgent(f.session, f.scope, pollen);
      });
      await screen.findByRole("textbox", { name: "Message Pollen" }, slow);
      cleanup();
      f.mount();
      await screen.findByRole("textbox", { name: "Message Pollen" }, slow);
      expect(f.enqueue.mock.calls.every(([input]) => "solo" in input)).toBe(
        true,
      );
      expect(readView(f.scope, welcomed, null)).toBe(pollenSolo);
      expect(readView(f.scope, "solo:default-agent", null)).toBe(pollen);
    });

    it("never replaces the saved Bestie when the provider names another agent for the Solo, which falls back to the DM", async () => {
      const f = await fixture({ hosted: true, solo: true });
      rememberFirstAgent(f.scope, pollen);
      await chooseDefaultAgent(f.session, f.scope, pollen);
      f.enqueue.mockResolvedValue({
        agent: fizz,
        channel: fizzDM,
        state: "sent",
      });
      f.mount();
      await screen.findByRole("textbox", { name: "Message Pollen" }, slow);
      await waitFor(() => expect(f.enqueue).toHaveBeenCalled());
      cleanup();
      f.mount();
      await screen.findByRole("textbox", { name: "Message Pollen" }, slow);
      expect(readView(f.scope, "solo:default-agent", null)).toBe(pollen);
      await waitFor(() => expect(f.enqueue).toHaveBeenCalledTimes(2));
    });

    it("keeps the owner out of a DM and offers Try again when the reservation fails", async () => {
      const f = await fixture({ hosted: true, solo: true });
      f.reserveSolo.mockRejectedValue(new Error("Provider unreachable"));
      rememberFirstAgent(f.scope, pollen);
      f.choose(pollen);
      f.mount();
      expect(
        await screen.findByText("Provider unreachable", {}, slow),
      ).toBeVisible();
      expect(f.open).not.toHaveBeenCalled();
      expect(f.start).not.toHaveBeenCalled();
      f.reserveSolo.mockResolvedValue({ agent: pollen, solo: pollenSolo });
      await userEvent.click(screen.getByRole("button", { name: "Try again" }));
      await screen.findByRole("textbox", { name: "Message Pollen" }, slow);
      expect(f.start).toHaveBeenCalledOnce();
    });
  });

  it("has its provider greet the verified DM once, with no local welcome or Say hi", async () => {
    const f = await hostedFirst();
    f.mount();
    await screen.findByRole("textbox", { name: "Message Pollen" });
    await waitFor(() => expect(f.enqueue).toHaveBeenCalledOnce());
    await waitFor(() => expect(providerNamed(f.scope)).toEqual([pollen]));
    expect(f.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        pubkey: pollen,
        community: "wss://test.example",
        channel: pollenDM,
      }),
    );
    expect(
      screen.queryByRole("article", { name: "Welcome to Buzz" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Say hi" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("region", { name: "Set up Buzz" }),
    ).not.toBeInTheDocument();
    expect(f.send).not.toHaveBeenCalled();
    act(() => f.updateRelay({ status: "connecting" }));
    act(() => f.updateRelay({ status: "ready" }));
    await screen.findByRole("textbox", { name: "Message Pollen" });
    cleanup();
    f.mount();
    await screen.findByRole("textbox", { name: "Message Pollen" });
    expect(f.enqueue).toHaveBeenCalledOnce();
  });

  it.each([
    ["proves it", true, false, 1],
    ["names it by name alone", false, false, 0],
    ["is still unfinished", true, true, 0],
  ] as const)(
    "is greeted once its setup an older build finished, only when its provider's records prove it: %s",
    async (_, proven, unfinished, greetings) => {
      const provenance = vi.fn(() => proven);
      const f = await fixture({ hosted: true, provenance, unfinished });
      f.choose(pollen);
      f.mount();
      await screen.findByRole("textbox", { name: "Message Pollen" });
      if (greetings)
        await waitFor(() => expect(f.enqueue).toHaveBeenCalledOnce());
      cleanup();
      f.mount();
      await screen.findByRole("textbox", { name: "Message Pollen" });
      expect(f.enqueue).toHaveBeenCalledTimes(greetings);
      if (unfinished) expect(provenance).not.toHaveBeenCalled();
      else
        expect(provenance).toHaveBeenCalledWith({
          pubkey: pollen,
          community: "wss://test.example",
        });
    },
  );

  it("shows the older DM its provider claimed for this agent once it verifies", async () => {
    const f = await hostedFirst();
    const greetedDM = "44444444-4444-4444-8444-444444444444";
    f.addDM(pollen, greetedDM, [["created_at", "1600000000"]]);
    f.addDM(pollen, pollenDM, [["created_at", "1700000000"]]);
    f.enqueue.mockResolvedValue({
      agent: pollen,
      channel: greetedDM,
      state: "sent",
    });
    const user = userEvent.setup();
    f.mount();
    await waitFor(() =>
      expect(f.enqueue).toHaveBeenCalledWith(
        expect.objectContaining({ pubkey: pollen, channel: pollenDM }),
      ),
    );
    await waitFor(() =>
      expect(readView(f.scope, welcomed, null)).toBe(greetedDM),
    );
    await user.type(
      await screen.findByRole("textbox", { name: "Message Pollen" }),
      "Morning",
    );
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() =>
      expect(f.send).toHaveBeenCalledWith(greetedDM, "Morning", [], []),
    );
    cleanup();
    f.mount();
    await screen.findByRole("textbox", { name: "Message Pollen" });
    expect(f.enqueue).toHaveBeenCalledOnce();
  });

  it.each([
    ["archived", [["archived", "true"]]],
    ["not verified here", undefined],
  ])(
    "keeps the current DM and asks again on a later visit while the claimed DM is %s",
    async (_, tags) => {
      const f = await hostedFirst();
      const greetedDM = "44444444-4444-4444-8444-444444444444";
      if (tags) f.addDM(pollen, greetedDM, tags);
      f.enqueue.mockResolvedValue({
        agent: pollen,
        channel: greetedDM,
        state: "sent",
      });
      const user = userEvent.setup();
      f.mount();
      await waitFor(() => expect(f.enqueue).toHaveBeenCalledOnce());
      await user.type(
        await screen.findByRole("textbox", { name: "Message Pollen" }),
        "Morning",
      );
      await user.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() =>
        expect(f.send).toHaveBeenCalledWith(pollenDM, "Morning", [], []),
      );
      expect(readView(f.scope, welcomed, null)).toBeNull();
      cleanup();
      f.mount();
      await waitFor(() => expect(f.enqueue).toHaveBeenCalledTimes(2));
    },
  );

  it("keeps the provider welcome retryable when the greeted DM can't be saved", async () => {
    const f = await hostedFirst();
    const greetedDM = "44444444-4444-4444-8444-444444444444";
    f.addDM(pollen, greetedDM, [["created_at", "1600000000"]]);
    f.addDM(pollen, pollenDM, [["created_at", "1700000000"]]);
    f.enqueue.mockResolvedValue({
      agent: pollen,
      channel: greetedDM,
      state: "sent",
    });
    const set = Storage.prototype.setItem;
    const full = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(function (this: Storage, key, value) {
        if (key.includes("bestie-owner-welcome")) throw new Error("full");
        return set.call(this, key, value);
      });
    f.mount();
    await waitFor(() => expect(f.enqueue).toHaveBeenCalledOnce());
    await screen.findByRole("textbox", { name: "Message Pollen" });
    expect(readView(f.scope, welcomed, null)).toBeNull();
    cleanup();
    full.mockRestore();
    f.mount();
    await waitFor(() => expect(f.enqueue).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(readView(f.scope, welcomed, null)).toBe(greetedDM),
    );
  });

  it("asks the provider again for the DM Bestie shows after the first one changed, not only for the one it first showed", async () => {
    const f = await hostedFirst();
    const second = "44444444-4444-4444-8444-444444444444";
    f.addDM(pollen, pollenDM, [["created_at", "1700000000"]]);
    f.addDM(pollen, second, [["created_at", "1600000000"]]);
    f.enqueue.mockRejectedValueOnce(new Error("timed out"));
    f.mount();
    await waitFor(() => expect(f.enqueue).toHaveBeenCalledOnce());
    await screen.findByRole("textbox", { name: "Message Pollen" });
    cleanup();
    const list = f.session.channels.list();
    f.setChannelList({
      ...list,
      channels: list.channels.map((channel) =>
        channel.id === pollenDM ? { ...channel, archived: true } : channel,
      ),
    });
    f.mount();
    await waitFor(() =>
      expect(f.enqueue).toHaveBeenLastCalledWith(
        expect.objectContaining({ pubkey: pollen, channel: second }),
      ),
    );
    expect(f.enqueue).toHaveBeenCalledTimes(2);
  });

  it("revalidates a receipt from before claimed DMs were verified, greeting once", async () => {
    const f = await hostedFirst();
    const greetedDM = "44444444-4444-4444-8444-444444444444";
    f.addDM(pollen, greetedDM, [["created_at", "1600000000"]]);
    f.addDM(pollen, pollenDM, [["created_at", "1700000000"]]);
    writeView(f.scope, `bestie-owner-welcome.v1:${pollen}`, pollenDM);
    f.enqueue.mockResolvedValue({
      agent: pollen,
      channel: greetedDM,
      state: "sent",
    });
    const user = userEvent.setup();
    f.mount();
    await waitFor(() => expect(f.enqueue).toHaveBeenCalledOnce());
    await waitFor(() =>
      expect(readView(f.scope, welcomed, null)).toBe(greetedDM),
    );
    await user.type(
      await screen.findByRole("textbox", { name: "Message Pollen" }),
      "Morning",
    );
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() =>
      expect(f.send).toHaveBeenCalledWith(greetedDM, "Morning", [], []),
    );
    cleanup();
    f.mount();
    await screen.findByRole("textbox", { name: "Message Pollen" });
    expect(f.enqueue).toHaveBeenCalledOnce();
  });

  it("keeps the page and sidebar on the same DM as the greeted DM's roster changes", async () => {
    const f = await hostedFirst();
    const greetedDM = "44444444-4444-4444-8444-444444444444";
    f.addDM(pollen, greetedDM, [["created_at", "1600000000"]]);
    f.addDM(pollen, pollenDM, [["created_at", "1700000000"]]);
    writeView(f.scope, welcomed, greetedDM);
    const page: RegisteredPage = {
      id: "bestie",
      key: "buzz.bestie/bestie",
      pluginId: "buzz.bestie",
      revision: "bundled",
      title: "Bestie",
      component: () => null,
    };
    function Promotion() {
      return (
        <output aria-label="promoted DM">
          {useBestieConversation(f.session) ?? "none"}
        </output>
      );
    }
    render(
      <BestieNavigationProvider pages={[page]} relay={f.relay}>
        <Promotion />
        {f.element()}
      </BestieNavigationProvider>,
      { reactStrictMode: true },
    );
    const user = userEvent.setup();
    async function sendsTo(channel: string) {
      await waitFor(() =>
        expect(screen.getByLabelText("promoted DM")).toHaveTextContent(channel),
      );
      f.send.mockClear();
      await user.type(
        await screen.findByRole("textbox", { name: "Message Pollen" }),
        "Morning",
      );
      await user.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() =>
        expect(f.send).toHaveBeenCalledWith(channel, "Morning", [], []),
      );
    }
    await sendsTo(greetedDM);
    act(() => f.changeRoster(greetedDM, [f.viewer, pollen, fizz]));
    await sendsTo(pollenDM);
    act(() => f.changeRoster(greetedDM, [f.viewer, pollen]));
    await sendsTo(greetedDM);
    expect(f.enqueue).not.toHaveBeenCalled();
  });

  it("keeps the Bestie when another device's claimed agent greeted a DM, which the owner can then choose", async () => {
    const f = await hostedFirst();
    const greetedDM = "55555555-5555-4555-8555-555555555555";
    f.addDM(fizz, greetedDM, [["created_at", "1600000000"]]);
    f.addDM(fizz, fizzDM, [["created_at", "1700000000"]]);
    f.enqueue.mockResolvedValue({
      agent: fizz,
      channel: greetedDM,
      state: "sent",
    });
    const user = userEvent.setup();
    f.mount();
    expect(
      await screen.findByRole("textbox", { name: "Message Pollen" }),
    ).toBeVisible();
    await waitFor(() => expect(welcomedChat(f.scope, fizz)).toBe(greetedDM));
    act(() => f.choose(fizz));
    await user.type(
      await screen.findByRole("textbox", { name: "Message Fizz" }),
      "Morning",
    );
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() =>
      expect(f.send).toHaveBeenCalledWith(greetedDM, "Morning", [], []),
    );
  });

  it("keeps the Bestie when another device already claimed another agent", async () => {
    const f = await hostedFirst();
    f.enqueue.mockResolvedValue({
      agent: fizz,
      channel: fizzDM,
      state: "sent",
    });
    f.mount();
    await waitFor(() => expect(welcomedChat(f.scope, fizz)).toBe(fizzDM));
    expect(
      await screen.findByRole("textbox", { name: "Message Pollen" }),
    ).toBeVisible();
    expect(f.enqueue).toHaveBeenCalledOnce();
    expect(readView(f.scope, welcomed, null)).toBeNull();
    cleanup();
    f.mount();
    expect(
      await screen.findByRole("textbox", { name: "Message Pollen" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("article", { name: "Welcome to Buzz" }),
    ).not.toBeInTheDocument();
    expect(f.enqueue).toHaveBeenCalledOnce();
    expect(f.send).not.toHaveBeenCalled();
  });

  it("settles once the claimed agent appears on a later inventory read, keeping the Bestie, then stops", async () => {
    const f = await hostedFirst();
    f.hide(fizz);
    let reads = 0;
    const refresh = f.session.agentChoices.refresh.bind(f.session.agentChoices);
    vi.spyOn(f.session.agentChoices, "refresh").mockImplementation(
      async (...args) => {
        await refresh(...args);
        if (++reads === 2) f.reveal(fizz);
      },
    );
    f.enqueue.mockImplementation(async () => {
      reads = 0;
      return { agent: fizz, channel: fizzDM, state: "sent" };
    });
    f.mount();
    await waitFor(() => expect(welcomedChat(f.scope, fizz)).toBe(fizzDM), slow);
    expect(reads).toBe(2);
    expect(
      await screen.findByRole("textbox", { name: "Message Pollen" }),
    ).toBeVisible();
    expect(f.enqueue).toHaveBeenCalledOnce();
    expect(providerNamed(f.scope)).toEqual([pollen, fizz]);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("keeps the Bestie when another device made the first agent and has no claim yet, which then asks for its greeting once chosen", async () => {
    const f = await hostedFirst();
    f.hide(fizz);
    let reads = 0;
    const refresh = f.session.agentChoices.refresh.bind(f.session.agentChoices);
    vi.spyOn(f.session.agentChoices, "refresh").mockImplementation(
      async (...args) => {
        await refresh(...args);
        if (++reads === 2) f.reveal(fizz);
      },
    );
    f.enqueue.mockRejectedValue(new AdoptExistingAgent(fizz));
    f.mount();
    await screen.findByRole("textbox", { name: "Message Pollen" });
    await waitFor(() => expect(reads).toBe(2), slow);
    expect(f.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ pubkey: pollen, channel: pollenDM }),
    );
    expect(providerNamed(f.scope)).toEqual([pollen, fizz]);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    cleanup();
    act(() => f.choose(fizz));
    f.mount();
    await screen.findByRole("textbox", { name: "Message Fizz" });
    await waitFor(() => expect(f.enqueue).toHaveBeenCalledTimes(2));
    expect(f.enqueue).toHaveBeenLastCalledWith(
      expect.objectContaining({ pubkey: fizz, channel: fizzDM }),
    );
  });

  it("leaves a Bestie chosen while the welcome was pending", async () => {
    const f = await hostedFirst();
    let answer!: (reason: unknown) => void;
    f.enqueue.mockImplementation(
      () => new Promise((_, reject) => (answer = reject)),
    );
    const refresh = vi.spyOn(f.session.agentChoices, "refresh");
    f.mount();
    await waitFor(() => expect(f.enqueue).toHaveBeenCalledOnce());
    act(() => f.choose(libraryOnly));
    refresh.mockClear();
    await act(async () => answer(new AdoptExistingAgent(fizz)));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    await act(async () => {});
    expect(readView(f.scope, "solo:default-agent", null)).toBe(libraryOnly);
  });

  it.each(["choice", "removal"])(
    "leaves a Bestie %s still saving to the account when the welcome answers",
    async (change) => {
      let record: string | null = null;
      let held: Promise<void> | undefined;
      const f = await fixture({
        hosted: true,
        account: {
          read: async () => record,
          write: async (agent) => {
            await held;
            record = agent;
          },
        },
      });
      rememberFirstAgent(f.scope, pollen);
      await chooseDefaultAgent(f.session, f.scope, pollen);
      let answer!: (reason: unknown) => void;
      f.enqueue.mockImplementation(
        () => new Promise((_, reject) => (answer = reject)),
      );
      f.mount();
      await waitFor(() => expect(f.enqueue).toHaveBeenCalledOnce());
      const save = deferred();
      held = save.promise;
      const saving =
        change === "choice"
          ? chooseDefaultAgent(f.session, f.scope, libraryOnly)
          : clearDefaultAgent(f.session, f.scope);
      const refresh = vi.spyOn(f.session.agentChoices, "refresh");
      await act(async () => answer(new AdoptExistingAgent(fizz)));
      await waitFor(() => expect(refresh).toHaveBeenCalled());
      await act(async () => {});
      held = undefined;
      save.resolve();
      await act(async () => {
        await saving;
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      const expected = change === "choice" ? libraryOnly : null;
      expect(record).toBe(expected);
      expect(readView(f.scope, "solo:default-agent", null)).toBe(expected);
    },
  );

  it("leaves a Bestie chosen again after another while the welcome was pending", async () => {
    let record: string | null = null;
    const f = await fixture({
      hosted: true,
      account: {
        read: async () => record,
        write: async (agent) => {
          record = agent;
        },
      },
    });
    rememberFirstAgent(f.scope, pollen);
    await chooseDefaultAgent(f.session, f.scope, pollen);
    let answer!: (reason: unknown) => void;
    f.enqueue.mockImplementation(
      () => new Promise((_, reject) => (answer = reject)),
    );
    f.mount();
    await waitFor(() => expect(f.enqueue).toHaveBeenCalledOnce());
    await act(async () => {
      await chooseDefaultAgent(f.session, f.scope, libraryOnly);
      await chooseDefaultAgent(f.session, f.scope, pollen);
    });
    const refresh = vi.spyOn(f.session.agentChoices, "refresh");
    await act(async () => answer(new AdoptExistingAgent(fizz)));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(record).toBe(pollen);
    expect(readView(f.scope, "solo:default-agent", null)).toBe(pollen);
  });

  describe("an explicit Bestie choice made while the welcome was pending", () => {
    const record = { value: null as string | null };
    const start = async () => {
      record.value = null;
      const f = await fixture({
        hosted: true,
        account: {
          read: async () => record.value,
          write: async (agent) => {
            record.value = agent;
          },
        },
      });
      rememberFirstAgent(f.scope, pollen);
      await chooseDefaultAgent(f.session, f.scope, pollen);
      return f;
    };
    const reselect = async (f: Awaited<ReturnType<typeof start>>) => {
      let resolve!: (claim: {
        agent: string;
        channel: string;
        state: string;
      }) => void;
      let reject!: (reason: unknown) => void;
      f.enqueue.mockImplementationOnce(
        () =>
          new Promise((done, fail) => {
            resolve = done;
            reject = fail;
          }),
      );
      f.mount();
      await waitFor(() => expect(f.enqueue).toHaveBeenCalledOnce());
      await act(async () => {
        await chooseDefaultAgent(f.session, f.scope, libraryOnly);
        await chooseDefaultAgent(f.session, f.scope, pollen);
      });
      return { resolve, reject };
    };
    const full = () => {
      const set = Storage.prototype.setItem;
      return vi
        .spyOn(Storage.prototype, "setItem")
        .mockImplementation(function (this: Storage, key, value) {
          if (key.includes("bestie-owner-welcome")) throw new Error("full");
          return set.call(this, key, value);
        });
    };
    const winner = { agent: fizz, channel: fizzDM, state: "sent" };

    it("is never undone by a later visit while that welcome is unsettled", async () => {
      const f = await start();
      const blocked = full();
      const answer = (await reselect(f)).resolve;
      await act(async () => answer(winner));
      await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
      expect(record.value).toBe(pollen);
      blocked.mockRestore();
      cleanup();
      f.enqueue.mockResolvedValue(winner);
      f.mount();
      await waitFor(() => expect(f.enqueue).toHaveBeenCalledTimes(2));
      await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
      expect(record.value).toBe(pollen);
      expect(readView(f.scope, "solo:default-agent", null)).toBe(pollen);
    });

    it.each([
      [
        "the claimed agent is still unavailable",
        async (f: Awaited<ReturnType<typeof start>>) => {
          f.hide(fizz);
          return {
            fail: (answer: Awaited<ReturnType<typeof reselect>>) =>
              answer.resolve(winner),
            recover: () => f.reveal(fizz),
          };
        },
      ],
      [
        "the request fails",
        async () => ({
          fail: (answer: Awaited<ReturnType<typeof reselect>>) =>
            answer.reject(new Error("offline")),
          recover: () => {},
        }),
      ],
      [
        "reading the inventory fails",
        async (f: Awaited<ReturnType<typeof start>>) => {
          const refresh = vi
            .spyOn(f.session.agentChoices, "refresh")
            .mockRejectedValue(new Error("inventory down"));
          return {
            fail: (answer: Awaited<ReturnType<typeof reselect>>) =>
              answer.resolve(winner),
            recover: () => refresh.mockRestore(),
          };
        },
      ],
    ])(
      "survives a failed attempt, so the next visit doesn't replace it when %s",
      async (_, route) => {
        const f = await start();
        const { fail, recover } = await route(f);
        const answer = await reselect(f);
        await act(async () => fail(answer));
        await act(async () => new Promise((r) => setTimeout(r, 2_500)));
        expect(record.value).toBe(pollen);
        recover();
        cleanup();
        f.enqueue.mockResolvedValue(winner);
        f.mount();
        await waitFor(() => expect(f.enqueue).toHaveBeenCalledTimes(2));
        await act(async () => new Promise((r) => setTimeout(r, 50)));
        expect(record.value).toBe(pollen);
        expect(readView(f.scope, "solo:default-agent", null)).toBe(pollen);
      },
      15_000,
    );

    it("stays tied to the unresolved welcome when a retry runs in a different verified DM", async () => {
      const f = await start();
      const second = "44444444-4444-4444-8444-444444444444";
      f.addDM(pollen, pollenDM, [["created_at", "1700000000"]]);
      f.addDM(pollen, second, [["created_at", "1600000000"]]);
      const answer = await reselect(f);
      await act(async () => answer.reject(new Error("offline")));
      await act(async () => new Promise((r) => setTimeout(r, 20)));
      cleanup();
      const list = f.session.channels.list();
      f.setChannelList({
        ...list,
        channels: list.channels.map((channel) =>
          channel.id === pollenDM ? { ...channel, archived: true } : channel,
        ),
      });
      f.enqueue.mockResolvedValue(winner);
      f.mount();
      await waitFor(() =>
        expect(f.enqueue).toHaveBeenLastCalledWith(
          expect.objectContaining({ channel: second }),
        ),
      );
      await act(async () => new Promise((r) => setTimeout(r, 50)));
      expect(record.value).toBe(pollen);
      expect(f.open.mock.calls.map(([keys]) => keys[0])).not.toContain(fizz);
    });

    it("ends with that welcome, so a later explicit choice is honoured", async () => {
      const f = await start();
      const answer = (await reselect(f)).resolve;
      await act(async () => answer(winner));
      await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
      expect(record.value).toBe(pollen);
      cleanup();
      await chooseDefaultAgent(f.session, f.scope, libraryOnly);
      f.mount();
      await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
      expect(f.enqueue).toHaveBeenCalledOnce();
      expect(record.value).toBe(libraryOnly);
      cleanup();
      await chooseDefaultAgent(f.session, f.scope, pollen);
      f.mount();
      await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
      expect(f.enqueue).toHaveBeenCalledOnce();
      expect(record.value).toBe(pollen);
    });
  });

  it("asks again on a later visit while the claimed agent is still missing", async () => {
    const f = await hostedFirst();
    f.hide(fizz);
    let reads = 0;
    const refresh = f.session.agentChoices.refresh.bind(f.session.agentChoices);
    vi.spyOn(f.session.agentChoices, "refresh").mockImplementation(
      async (...args) => {
        await refresh(...args);
        reads++;
      },
    );
    f.enqueue.mockResolvedValue({
      agent: fizz,
      channel: fizzDM,
      state: "sent",
    });
    f.mount();
    await waitFor(() => expect(reads).toBe(3), slow);
    expect(
      await screen.findByRole("textbox", { name: "Message Pollen" }),
    ).toBeVisible();
    cleanup();
    f.reveal(fizz);
    f.mount();
    await waitFor(() => expect(welcomedChat(f.scope, fizz)).toBe(fizzDM));
    expect(
      await screen.findByRole("textbox", { name: "Message Pollen" }),
    ).toBeVisible();
    expect(f.enqueue).toHaveBeenCalledTimes(2);
  });

  it("keeps the DM open without an error when the provider's answer is lost, and asks again on a later visit", async () => {
    const f = await hostedFirst();
    f.enqueue.mockRejectedValueOnce(
      new DOMException("The operation timed out.", "TimeoutError"),
    );
    f.mount();
    await waitFor(() => expect(f.enqueue).toHaveBeenCalledOnce());
    expect(
      await screen.findByRole("textbox", { name: "Message Pollen" }),
    ).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    // The provider may have greeted it anyway, and been renamed there.
    expect(providerNamed(f.scope)).toEqual([pollen]);
    cleanup();
    f.mount();
    await waitFor(() => expect(f.enqueue).toHaveBeenCalledTimes(2));
    cleanup();
    f.mount();
    await screen.findByRole("textbox", { name: "Message Pollen" });
    expect(f.enqueue).toHaveBeenCalledTimes(2);
  });
});

it("does not ask a provider to greet a local first agent, a hosted one not just created, or one an older build welcomed", async () => {
  const local = await fixture();
  rememberFirstAgent(local.scope, pollen);
  local.choose(pollen);
  local.mount();
  expect(
    await screen.findByRole("article", { name: "Welcome to Buzz" }),
  ).toBeVisible();
  expect(local.enqueue).not.toHaveBeenCalled();
  cleanup();
  const hosted = await fixture({ hosted: true, existing: true });
  hosted.choose(pollen);
  hosted.mount();
  await screen.findByRole("textbox", { name: "Message Pollen" });
  expect(hosted.enqueue).not.toHaveBeenCalled();
  cleanup();
  // A build before provider welcomes kept only this receipt for a first
  // agent of any harness, and showed it the local welcome.
  const upgraded = await fixture({ hosted: true });
  writeView(upgraded.scope, `bestie-first-agent.v1:${pollen}`, {
    channel: null,
  });
  upgraded.choose(pollen);
  upgraded.mount();
  expect(
    await screen.findByRole("article", { name: "Welcome to Buzz" }),
  ).toBeVisible();
  expect(upgraded.enqueue).not.toHaveBeenCalled();
});

it("reuses an existing DM and its ordinary draft after leaving and reopening Bestie", async () => {
  const f = await fixture({ existing: true });
  writeView(f.scope, `draft:${pollenDM}`, "Existing DM draft");
  f.choose(pollen);
  const view = f.mount();
  expect(
    await screen.findByRole("textbox", { name: "Message Pollen" }),
  ).toHaveTextContent("Existing DM draft");
  expect(f.open).not.toHaveBeenCalled();
  expect(
    screen.queryByRole("article", { name: "Welcome to Buzz" }),
  ).not.toBeInTheDocument();
  view.unmount();
  f.mount();
  expect(
    await screen.findByRole("textbox", { name: "Message Pollen" }),
  ).toHaveTextContent("Existing DM draft");
  expect(f.open).not.toHaveBeenCalled();
});

it("keeps the promoted verified DM usable through discovery failure until absence is confirmed", async () => {
  const f = await fixture({ existing: true });
  const agents = f.native.snapshot().agents;
  f.choose(pollen);
  writeView(f.scope, `draft:${pollenDM}`, "Keep the existing draft");
  const page: RegisteredPage = {
    id: "bestie",
    key: "buzz.bestie/bestie",
    pluginId: "buzz.bestie",
    revision: "bundled",
    title: "Bestie",
    component: () => null,
  };
  function Promotion() {
    return (
      <output aria-label="promoted DM">
        {useBestieConversation(f.session) ?? "none"}
      </output>
    );
  }
  render(
    <BestieNavigationProvider pages={[page]} relay={f.relay}>
      <Promotion />
      {f.element()}
    </BestieNavigationProvider>,
    { reactStrictMode: true },
  );
  const input = await screen.findByRole("textbox", { name: "Message Pollen" });
  expect(input).toHaveTextContent("Keep the existing draft");
  expect(screen.getByLabelText("promoted DM")).toHaveTextContent(pollenDM);
  act(() => {
    f.native.set({
      status: "error",
      agents: [],
      error: "Local agents unavailable",
    });
  });
  expect(f.session.agentChoices.snapshot()).toMatchObject({ complete: false });
  expect(
    f.session.agentChoices.snapshot().selectable.map((agent) => agent.pubkey),
  ).not.toContain(pollen);
  expect(
    await screen.findByRole("textbox", { name: "Message your agent" }),
  ).toBe(input);
  expect(input).toHaveTextContent("Keep the existing draft");
  expect(screen.getByLabelText("promoted DM")).toHaveTextContent(pollenDM);
  act(() => f.native.set({ status: "ready", agents }));
  expect(await screen.findByRole("textbox", { name: "Message Pollen" })).toBe(
    input,
  );
  act(() => f.native.set({ status: "ready", agents: [] }));
  expect(await screen.findByText("Your agent is no longer here")).toBeVisible();
  expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  expect(screen.getByLabelText("promoted DM")).toHaveTextContent("none");
  expect(f.open).not.toHaveBeenCalled();
});

it("follows a bestie changed elsewhere without carrying the old DM draft or modifying the Solo draft", async () => {
  const f = await fixture();
  const user = userEvent.setup();
  writeView(f.scope, "solo:new-draft", "Untouched Solo notes");
  f.choose(pollen);
  f.mount();
  await user.type(
    await screen.findByRole("textbox", { name: "Message Pollen" }),
    "Keep these notes",
  );
  expect(
    screen.queryByRole("button", { name: /Change.*bestie/i }),
  ).not.toBeInTheDocument();
  act(() => {
    f.choose(fizz);
  });
  expect(
    await screen.findByRole("textbox", { name: "Message Fizz" }),
  ).not.toHaveTextContent("Keep these notes");
  act(() => {
    f.choose(pollen);
  });
  expect(
    await screen.findByRole("textbox", { name: "Message Pollen" }),
  ).toHaveTextContent("Keep these notes");
  expect(readView(f.scope, "solo:new-draft", "")).toBe("Untouched Solo notes");
});

it("does not display a stale open after the selection changes, and aborts it on unmount", async () => {
  const f = await fixture({ hold: true });
  f.choose(pollen);
  const view = f.mount();
  await waitFor(() => expect(f.open).toHaveBeenCalled());
  expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  act(() => {
    f.choose(fizz);
  });
  await screen.findByRole("textbox", { name: "Message Fizz" });
  await act(async () => {
    f.gate.resolve();
  });
  expect(
    screen.queryByRole("textbox", { name: "Message Pollen" }),
  ).not.toBeInTheDocument();
  expect(
    f.open.mock.calls
      .filter(([keys]) => keys[0] === pollen)
      .every(([, signal]) => signal.aborted),
  ).toBe(true);
  view.unmount();
});

it("reports an open failure and retries through the same DM owner", async () => {
  const f = await fixture();
  f.open.mockRejectedValueOnce(new Error("DM temporarily unavailable"));
  // StrictMode abandons its initial effect; both initial opens must fail.
  f.open.mockRejectedValueOnce(new Error("DM temporarily unavailable"));
  f.choose(pollen);
  f.mount();
  await screen.findByText("DM temporarily unavailable");
  expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByRole("textbox", { name: "Message Pollen" });
});

it("keeps a failed DM retry focused and announces another failure", async () => {
  const f = await fixture();
  f.open.mockRejectedValueOnce(new Error("DM temporarily unavailable"));
  // StrictMode abandons its initial effect; both initial opens must fail.
  f.open.mockRejectedValueOnce(new Error("DM temporarily unavailable"));
  let rejectRetry!: (reason: unknown) => void;
  f.open.mockImplementationOnce(
    () =>
      new Promise<string>((_resolve, reject) => {
        rejectRetry = reject;
      }),
  );
  f.choose(pollen);
  f.mount();
  await screen.findByText("DM temporarily unavailable");
  const retry = screen.getByRole("button", { name: "Try again" });
  await userEvent.click(retry);
  expect(retry).toHaveFocus();
  await waitFor(() => expect(retry).toHaveAttribute("aria-busy", "true"));
  await act(async () => rejectRetry(new Error("DM still unavailable")));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "DM still unavailable",
  );
  expect(screen.getByRole("button", { name: "Try again" })).toBe(retry);
  expect(retry).toHaveFocus();
});

async function threadHistoryFixture({ resolves = false } = {}) {
  const f = await fixture({ existing: true, withReply: true });
  f.choose(pollen);
  const previous = {
    version: 1,
    kind: "page",
    pluginId: "buzz.channels",
    pageId: "channels",
  } as const;
  const bestie = {
    version: 1,
    kind: "page",
    pluginId: "buzz.bestie",
    pageId: "bestie",
  } as const;
  const controller = createNavigationController(createMemoryHistory(previous));
  disposals.push(controller.dispose);
  const navigator = controller.navigation;
  void navigator.open(bestie);
  const pageNavigation = (): PageNavigation => {
    const { entry, attempt } = navigator.snapshot();
    const request: PageNavigation = {
      entryId: entry.id,
      openingId: entry.id,
      target: entry.target,
      signal: attempt.signal,
      ...(attempt.focus ? { focus: attempt.focus } : {}),
      position: () => undefined,
      savePosition() {},
      passThrough: () => () => {},
      forSession: () => request,
      // A page that hasn't settled its visit can still resolve it in place.
      resolve: (target) => resolves && controller.resolve(attempt, target),
      complete: () => true,
    };
    return request;
  };
  const view = render(
    f.element({ renderedNavigator: navigator, navigation: pageNavigation() }),
    { reactStrictMode: true },
  );
  const rerender = () =>
    view.rerender(
      f.element({ renderedNavigator: navigator, navigation: pageNavigation() }),
    );

  return { ...f, navigator, bestie, previous, rerender, view, pageNavigation };
}

it("restores Bestie threads with Back and Forward and retires every explicitly closed visit", async () => {
  setThreadPlacementPreference("side");
  const f = await threadHistoryFixture();
  const { navigator, rerender, bestie } = f;
  await userEvent.click(
    await screen.findByRole("button", { name: "View thread: 1 reply" }),
  );
  const threadTarget = navigator.snapshot().entry.target;
  expect(
    threadTarget.kind === "page"
      ? bestieRoute(threadTarget.route?.params)
      : undefined,
  ).toEqual({
    channelId: pollenDM,
    messageId: f.rootId,
    threadRootId: f.rootId,
  });
  rerender();
  expect(await screen.findByLabelText("Thread")).toBeVisible();

  act(() => navigator.back());
  rerender();
  expect(
    await screen.findByRole("textbox", { name: "Message Pollen" }),
  ).toBeVisible();
  act(() => navigator.forward());
  rerender();
  expect(await screen.findByLabelText("Thread")).toBeVisible();

  const other = {
    version: 1,
    kind: "page",
    pluginId: "buzz.agents",
    pageId: "agents",
  } as const;
  void navigator.open(other);
  rerender();
  void navigator.open(bestie);
  rerender();
  void navigator.open(threadTarget);
  rerender();
  expect(await screen.findByLabelText("Thread")).toBeVisible();

  await userEvent.click(
    screen.getByRole("button", { name: "Close Are you there? tab" }),
  );
  rerender();
  expect(navigator.snapshot().entry.target).toEqual(bestie);
  act(() => navigator.back());
  expect(navigator.snapshot().entry.target).toEqual(other);
  act(() => navigator.back());
  expect(navigator.snapshot().entry.target).toEqual(bestie);
  act(() => navigator.forward());
  expect(navigator.snapshot().entry.target).toEqual(other);
  act(() => navigator.forward());
  expect(navigator.snapshot().entry.target).toEqual(bestie);
});

it("reads a Bestie thread's address inline under Inline after the page settled its visit", async () => {
  const f = await threadHistoryFixture();
  const { navigator, rerender, bestie } = f;
  // The address names a reply; the thread opens inline at it.
  const reply = "c".repeat(64);
  void navigator.open(
    bestieThreadTarget(bestie, {
      channelId: pollenDM,
      messageId: reply,
      threadRootId: f.rootId,
    }),
  );
  rerender();
  await waitFor(() =>
    expect(navigator.snapshot().entry.target).toEqual(
      bestieInlineTarget(bestie, {
        channelId: pollenDM,
        inline: f.rootId,
        inlineMessage: reply,
      }),
    ),
  );
  expect(
    screen.queryByRole("tab", { name: "Are you there?" }),
  ).not.toBeInTheDocument();
});

it("brings the conversation forward when a Bestie thread's address resolves inline in place", async () => {
  setThreadPlacementPreference("main");
  const f = await threadHistoryFixture({ resolves: true });
  const { navigator, rerender, bestie } = f;
  await userEvent.click(
    await screen.findByRole("button", { name: "View thread: 1 reply" }),
  );
  rerender();
  await waitFor(() =>
    expect(
      document.querySelector('[role="tab"][data-tab-value="conversation"]'),
    ).toHaveAttribute("aria-selected", "false"),
  );
  // Another thread's address reads inline over the conversation, so the
  // thread tab selected in the main pane gives way to it.
  setThreadPlacementPreference("inline");
  const other = "d".repeat(64);
  void navigator.open(
    bestieThreadTarget(bestie, {
      channelId: pollenDM,
      messageId: other,
      threadRootId: other,
    }),
  );
  rerender();
  await waitFor(() =>
    expect(navigator.snapshot().entry.target).toEqual(
      bestieInlineTarget(bestie, { channelId: pollenDM, inline: other }),
    ),
  );
  rerender();
  await waitFor(() =>
    expect(
      document.querySelector('[role="tab"][data-tab-value="conversation"]'),
    ).toHaveAttribute("aria-selected", "true"),
  );
});

it("retires an old Bestie's thread visits instead of reading them in the replacement DM", async () => {
  setThreadPlacementPreference("side");
  const f = await threadHistoryFixture();
  const { navigator, rerender, bestie, previous } = f;
  await userEvent.click(
    await screen.findByRole("button", { name: "View thread: 1 reply" }),
  );
  const threadTarget = navigator.snapshot().entry.target;
  rerender();
  expect(await screen.findByLabelText("Thread")).toBeVisible();
  // Repeated visits to A's thread must all retire, not only the current one.
  act(() => void navigator.open(bestie));
  rerender();
  act(() => void navigator.open(threadTarget));
  rerender();
  expect(await screen.findByLabelText("Thread")).toBeVisible();
  const agents = {
    version: 1,
    kind: "page",
    pluginId: "buzz.agents",
    pageId: "agents",
  } as const;
  act(() => void navigator.open(agents));
  // The page is not mounted while the owner changes Bestie in Agents.
  f.view.unmount();
  const readThread = vi.spyOn(f.session, "thread");
  act(() => f.choose(fizz));
  act(() => navigator.back());
  const restored = render(
    f.element({
      renderedNavigator: navigator,
      navigation: f.pageNavigation(),
    }),
    { reactStrictMode: true },
  );
  expect(
    await screen.findByRole("textbox", { name: "Message Fizz" }),
  ).toBeVisible();
  await waitFor(() =>
    expect(navigator.snapshot().entry.target).toEqual(bestie),
  );
  expect(screen.queryByLabelText("Thread")).not.toBeInTheDocument();
  expect(readThread).not.toHaveBeenCalled();
  restored.unmount();
  act(() => navigator.back());
  expect(navigator.snapshot().entry.target).toEqual(bestie);
  act(() => navigator.back());
  expect(navigator.snapshot().entry.target).toEqual(previous);
  act(() => navigator.forward());
  expect(navigator.snapshot().entry.target).toEqual(bestie);
  act(() => navigator.forward());
  expect(navigator.snapshot().entry.target).toEqual(bestie);
  act(() => navigator.forward());
  expect(navigator.snapshot().entry.target).toEqual(agents);
});

it("never renders a DM whose signed membership does not match the chosen agent", async () => {
  const f = await fixture({ badRoster: true });
  f.choose(pollen);
  f.mount();
  await screen.findByText(
    "The conversation’s participants could not be confirmed. Try again.",
  );
  expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
});

it("keeps the saved Bestie visible through reconnect and offers connection recovery", async () => {
  const f = await fixture({ existing: true });
  f.choose(pollen);
  f.mount();
  await screen.findByRole("textbox", { name: "Message Pollen" });
  act(() => f.updateRelay({ status: "connecting" }));
  expect(screen.getByRole("heading", { name: "Pollen" })).toBeVisible();
  expect(screen.getByText("Connecting…")).toBeVisible();
  expect(
    screen.queryByRole("button", { name: "Set up Bestie" }),
  ).not.toBeInTheDocument();
  act(() =>
    f.updateRelay({ status: "error", error: "Community temporarily offline" }),
  );
  expect(screen.getByText("Community temporarily offline")).toBeVisible();
  await userEvent.click(
    screen.getByRole("button", { name: "Retry connection" }),
  );
  expect(f.retryConnection).toHaveBeenCalledOnce();
});

it("recovers a saved agent missing from a partial inventory through refresh", async () => {
  const f = await fixture({ localFailed: true });
  f.choose(pollen);
  f.mount();
  expect(await screen.findByText("Local agents unavailable")).toBeVisible();
  expect(f.session.agentChoices.snapshot()).toMatchObject({
    status: "ready",
    complete: false,
    error: "Local agents unavailable",
  });
  expect(f.open).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByRole("textbox", { name: "Message Pollen" });
  expect(f.session.agentChoices.snapshot()).toMatchObject({
    status: "ready",
    complete: true,
  });
  expect(f.session.agentChoices.snapshot()).not.toHaveProperty("error");
});

it("replaces a missing saved Bestie from the chooser in place", async () => {
  const f = await fixture();
  f.choose(pollen);
  f.makePollenIneligible();
  f.mount();
  expect(
    await screen.findByRole("heading", { name: "Pollen is no longer here" }),
  ).toBeVisible();
  const user = userEvent.setup();
  await user.click(
    screen.getByRole("combobox", {
      name: "Choose an eligible agent or create a new one:",
    }),
  );
  await user.click(await screen.findByRole("option", { name: /^Fizz / }));
  expect(
    await screen.findByRole("textbox", { name: "Message Fizz" }),
  ).toBeVisible();
  expect(f.open).toHaveBeenCalledWith(
    [fizz],
    expect.any(AbortSignal),
    undefined,
  );
});

it("does not use a known-archived identity's DM during partial discovery", async () => {
  const f = await fixture({
    existing: true,
    localFailed: true,
    archived: true,
  });
  await f.session.archives.refresh();
  expect(f.session.agentChoices.snapshot().archives.archived).toContain(pollen);
  // Keep both source reads settled and failed while archive evidence stays ready.
  f.native.onRefresh(() => {});
  f.choose(pollen);
  f.mount();
  await waitFor(() =>
    expect(screen.getByText("Local agents unavailable")).toBeVisible(),
  );
  expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  expect(f.open).not.toHaveBeenCalled();
});

it("rechecks eligibility before retrying a failed DM open", async () => {
  const f = await fixture();
  f.open.mockRejectedValueOnce(new Error("DM temporarily unavailable"));
  f.open.mockRejectedValueOnce(new Error("DM temporarily unavailable"));
  f.choose(pollen);
  f.mount();
  await screen.findByText("DM temporarily unavailable");
  const attempts = f.open.mock.calls.length;
  f.makePollenIneligible();
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(
    await screen.findByText(
      "This agent is no longer available in this community.",
    ),
  ).toBeVisible();
  expect(f.open).toHaveBeenCalledTimes(attempts);
});

// Mounted without a page visit, which an inline thread needs: the thread
// opens as a tab under the default inline placement too.
it("keeps the welcome, DM and draft mounted beside a thread and retains the reply draft while collapsing its pane", async () => {
  const f = await fixture({ existing: true, withReply: true });
  rememberFirstAgent(f.scope, pollen);
  f.choose(pollen);
  f.mount();
  const user = userEvent.setup();
  const composer = await screen.findByRole("textbox", {
    name: "Message Pollen",
  });
  const welcome = await screen.findByRole("article", {
    name: "Welcome to Buzz",
  });
  await user.type(composer, "Main draft");
  await user.click(
    await screen.findByRole("button", { name: "View thread: 1 reply" }),
  );
  expect(await screen.findByLabelText("Thread")).toBeVisible();
  expect(screen.getByRole("article", { name: "Welcome to Buzz" })).toBe(
    welcome,
  );
  expect(screen.getByRole("textbox", { name: "Message Pollen" })).toBe(
    composer,
  );
  expect(composer).toHaveTextContent("Main draft");
  const reply = screen.getByRole("textbox", { name: "Reply to thread" });
  await user.type(reply, "Reply draft");
  await user.click(screen.getByRole("button", { name: "Toggle tab pane" }));
  expect(composer).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Toggle tab pane" }));
  expect(await screen.findByRole("textbox", { name: "Reply to thread" })).toBe(
    reply,
  );
  expect(reply).toHaveTextContent("Reply draft");
  await user.click(
    screen.getByRole("button", { name: "Close Are you there? tab" }),
  );
  expect(composer).toHaveTextContent("Main draft");
  expect(screen.queryByLabelText("Thread")).not.toBeInTheDocument();
  expect(screen.getByRole("article", { name: "Welcome to Buzz" })).toBe(
    welcome,
  );
  expect(f.send).not.toHaveBeenCalled();
});

it.each(["side", "bottom", "tab"] as const)(
  "offers DM plugin controls and opens their %s content in Bestie",
  async (placement) => {
    const f = await fixture({ existing: true });
    f.choose(pollen);
    const user = userEvent.setup();
    f.setPanels([
      {
        id: "test",
        key: "test/control",
        pluginId: "test",
        revision: "1",
        title: "Call control",
        matches: (target) => target === "test:call",
        channelPlacement: placement,
        channelLauncher: ({ context, toggle, available }) => (
          <button
            type="button"
            onClick={() => {
              if (available()) toggle("test:call");
            }}
          >
            Call {context.channelId}
          </button>
        ),
        component: ({ close }) => (
          <button type="button" onClick={close}>
            Close call content
          </button>
        ),
      } satisfies RegisteredPanel,
    ]);
    f.mount();
    await user.click(
      await screen.findByRole("button", { name: `Call ${pollenDM}` }),
    );
    expect(
      await screen.findByRole("button", { name: "Close call content" }),
    ).toBeVisible();
    expect(
      screen.getByRole("textbox", { name: "Message Pollen" }),
    ).toBeInTheDocument();
    await act(async () => f.setPanels([]));
    expect(
      screen.queryByRole("button", { name: `Call ${pollenDM}` }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Close call content" }),
    ).toBeNull();
  },
);

it("offers the shared DM actions and channel details in Bestie", async () => {
  const f = await fixture({ existing: true });
  f.choose(pollen);
  const user = userEvent.setup();
  f.mount();
  await user.click(
    await screen.findByRole("button", { name: "Channel actions" }),
  );
  await user.click(
    await screen.findByRole("menuitem", { name: "View channel details" }),
  );
  expect(
    await screen.findByRole("tab", { name: "Channel settings" }),
  ).toBeVisible();
  expect(
    screen.getByRole("textbox", { name: "Message Pollen" }),
  ).toBeInTheDocument();
});

it.each([
  "legacy roster",
  "joined without peers",
  "denied with retained peers",
])(
  "opens eligible Bestie menu panels using viewer authority: %s",
  async (membership) => {
    const f = await fixture({ existing: true });
    f.choose(pollen);
    const user = userEvent.setup();
    f.setPanels([
      {
        id: "canvas",
        key: "test/canvas",
        pluginId: "test",
        revision: "1",
        title: "Canvas",
        matches: () => false,
        channelMenu: {
          label: "View canvas",
          eligible: (channel) => channel.id === pollenDM,
        },
        component: ({ channelContext }) => (
          <p>Canvas for {channelContext?.channelId}</p>
        ),
      } satisfies RegisteredPanel,
    ]);
    f.mount();
    await user.click(
      await screen.findByRole("button", { name: "Channel actions" }),
    );
    const action = await screen.findByRole("menuitem", { name: "View canvas" });
    // Change only the authoritative read at click time. The rendered menu is
    // already open, so denial must be rechecked by the Bestie handler itself.
    const list = f.session.channels.list();
    const current = list.channels.find((channel) => channel.id === pollenDM);
    if (!current) throw new Error("Fixture needs the selected DM");
    if (membership !== "legacy roster") {
      const { members: _peers, ...withoutPeers } = current;
      const updated =
        membership === "joined without peers"
          ? {
              ...withoutPeers,
              viewerMembership: { pubkey: f.viewer, joined: true },
            }
          : {
              ...current,
              viewerMembership: { pubkey: f.viewer, joined: false },
            };
      f.setChannelList({
        ...list,
        channels: list.channels.map((channel) =>
          channel.id === pollenDM ? updated : channel,
        ),
      });
    }
    await user.click(action);
    if (membership === "denied with retained peers") {
      expect(screen.queryByText(`Canvas for ${pollenDM}`)).toBeNull();
    } else {
      expect(await screen.findByText(`Canvas for ${pollenDM}`)).toBeVisible();
    }
    expect(
      screen.getByRole("textbox", { name: "Message Pollen" }),
    ).toBeInTheDocument();
  },
);

it("opens the DM an addition lands in, when Bestie's Members starts or finds another", async () => {
  const f = await fixture();
  f.choose(pollen);
  const user = userEvent.setup();
  f.mount();
  await screen.findByRole("textbox", { name: "Message Pollen" });
  await user.click(screen.getByRole("button", { name: "Channel actions" }));
  await user.click(
    await screen.findByRole("menuitem", { name: "View channel details" }),
  );
  await user.click(await screen.findByRole("button", { name: "View members" }));
  await waitFor(() => expect(membersDialog.onOpenMessage).toBeDefined());
  let opened: boolean | undefined;
  act(() => {
    opened = membersDialog.onOpenMessage?.(
      `buzz://channel/${encodeURIComponent(fizzDM)}`,
    );
  });
  expect(opened).toBe(true);
  await waitFor(() =>
    expect(f.navigator.snapshot().entry.target).toMatchObject({
      kind: "conversation",
      channelId: fizzDM,
    }),
  );
});
