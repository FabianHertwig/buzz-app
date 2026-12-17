import { rememberFirstAgent } from "../../features/agents/first-creation";
import { useFirstAgentIntroduction } from "../../features/agents/FirstAgentWelcome";
// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { Context } from "@deepseek-ai/cordis";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useMemo, useSyncExternalStore } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentChoicesSnapshot } from "../../features/agents/choices";
import { readyAgentChoices } from "../../features/agents/test-fakes";
import type { Agents } from "../../features/agents/service";
import { createNavigationController } from "../../features/navigation/controller";
import { createMemoryHistory } from "../../features/navigation/history";
import {
  provideNavigation,
  type PageNavigation,
} from "../../features/navigation/service";
import type { OpenTarget } from "../../features/navigation/targets";
import type { RelayData } from "../../features/relay/service";
import { createRelaySession } from "../../features/relay/session";
import {
  keypair,
  metadata,
  roster,
  signed,
} from "../../features/relay/testing";
import { readView, writeView } from "../../shared/view-state";
import {
  setDefaultAgent,
  useSavedAgent,
} from "../../features/solo/default-agent";
import { PinnedBestie } from "./PinnedBestie";

const disposals: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  cleanup();
  for (const dispose of disposals.splice(0).reverse()) await dispose();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});
const pollen = "b".repeat(64),
  fizz = "c".repeat(64);
const dm = "11111111-1111-4111-8111-111111111111";
const page = {
  version: 1,
  kind: "page",
  pluginId: "buzz.bestie",
  pageId: "bestie",
} as const;
const agentsSnapshot = { status: "ready", agents: [] };
const agentTypes: readonly never[] = [];
const fakeAgents = {
  snapshot: () => agentsSnapshot,
  types: () => agentTypes,
  subscribe: () => () => {},
  find: () => undefined,
} as unknown as Agents;

async function fixture({
  existing = true,
  failedDiscovery = false,
  badRoster = false,
  archived = false,
  archivesStatus = "ready" as AgentChoicesSnapshot["archives"]["status"],
  relayHidden = [] as readonly string[],
  initialTarget = page as OpenTarget,
} = {}) {
  const viewer = keypair(),
    authority = keypair();
  let discovery = existing
    ? [
        metadata(authority, dm, "Pollen", undefined, [["t", "dm"]]),
        roster(authority, dm, [viewer.pubkey, badRoster ? fizz : pollen]),
      ]
    : [];
  const open = vi.fn(async () => {
    discovery = [
      metadata(authority, dm, "Pollen", undefined, [["t", "dm"]]),
      roster(authority, dm, [viewer.pubkey, pollen]),
    ];
    return dm;
  });
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: authority.pubkey,
    scope: "https://test.example",
    media: () => undefined,
    query: async (filters) =>
      filters.some((filter) =>
        filter.kinds?.some((kind) => kind === 39000 || kind === 39002),
      )
        ? discovery
        : [],
    openDirectMessage: open,
    writer: {
      kinds: [9],
      sign: async (event) => signed(viewer, event),
      publish: async () => {},
    },
  });
  disposals.push(owner.dispose);
  owner.session.channels.ensureList();
  await waitFor(() =>
    expect(owner.session.channels.list().status).toBe("ready"),
  );
  const choices = readyAgentChoices([{ pubkey: pollen, name: "Pollen" }]);
  let choiceState: AgentChoicesSnapshot = {
    ...choices,
    selectable: failedDiscovery || archived ? [] : choices.selectable,
    complete: !failedDiscovery,
    status: failedDiscovery ? "error" : "ready",
    ...(failedDiscovery ? { error: "Discovery unavailable" } : {}),
    archives: {
      status: archivesStatus,
      archived: archived ? [pollen] : [],
    },
  };
  const choiceListeners = new Set<() => void>();
  const lifecycleSnapshot = {
    status: "ready" as const,
    hidden: relayHidden,
  };
  const session = {
    ...owner.session,
    channelLifecycle: relayHidden.length
      ? {
          ...owner.session.channelLifecycle,
          snapshot: () => lifecycleSnapshot,
          subscribe: () => () => {},
        }
      : owner.session.channelLifecycle,
    agentChoices: {
      snapshot: () => choiceState,
      subscribe(listener: () => void) {
        choiceListeners.add(listener);
        return () => choiceListeners.delete(listener);
      },
      retain: () => () => {},
      ensure() {},
      refresh: vi.fn(),
    },
  };
  const scope = `https://test.example:${viewer.pubkey}`;
  setDefaultAgent(scope, pollen);
  const snapshot = {
    status: "ready",
    generation: 1,
    session,
    scope,
    viewer: viewer.pubkey,
    origin: "https://test.example",
  };
  const relay = {
    snapshot: () => snapshot,
    subscribe: () => () => {},
  } as unknown as RelayData;
  const controller = createNavigationController(
    createMemoryHistory(initialTarget),
  );
  disposals.push(controller.dispose);
  const navigator = controller.navigation;
  function Harness() {
    const { attempt, entry } = useSyncExternalStore(
      navigator.subscribe,
      navigator.snapshot,
    );
    const saved = useSavedAgent(session, scope);
    const navigation = useMemo(
      () =>
        ({
          entryId: entry.id,
          openingId: attempt.id,
          target: entry.target,
          signal: attempt.signal,
          resolve: (target) => controller.resolve(attempt, target),
          complete: (result) => controller.complete(attempt, result),
          passThrough: (passes) => controller.passThrough(entry.id, passes),
        }) as PageNavigation,
      [attempt, entry],
    );
    return (
      <>
        <output aria-label="Saved Bestie">{saved}</output>
        {entry.target.kind === "page" && entry.target.pageId === "bestie" && (
          <PinnedBestie
            relay={relay}
            navigator={navigator}
            navigation={navigation}
            agents={fakeAgents}
          />
        )}
      </>
    );
  }
  return {
    open,
    navigator,
    controller,
    relay,
    session,
    scope,
    viewer: viewer.pubkey,
    updateChoices(patch: Partial<AgentChoicesSnapshot>, notify = true) {
      choiceState = { ...choiceState, ...patch };
      if (notify) for (const listener of choiceListeners) listener();
    },
    mount: () => render(<Harness />),
    withoutVisit: () =>
      render(
        <PinnedBestie
          relay={relay}
          navigator={navigator}
          agents={fakeAgents}
        />,
      ),
  };
}

it.each([false, true])(
  "opens the same verified DM through ordinary navigation despite discovery failure (%s), preserving the choice and draft",
  async (failedDiscovery) => {
    const f = await fixture({ failedDiscovery });
    writeView(f.scope, `draft:${dm}`, "Keep this existing draft");
    f.mount();
    await waitFor(() =>
      expect(f.navigator.snapshot().entry.target).toMatchObject({
        kind: "conversation",
        channelId: dm,
      }),
    );
    expect(f.open).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Saved Bestie")).toHaveTextContent(pollen);
    expect(readView(f.scope, `draft:${dm}`, "")).toBe(
      "Keep this existing draft",
    );
  },
);

it("opens a missing DM through the shared owner and retries its failure", async () => {
  const f = await fixture({ existing: false });
  f.open.mockRejectedValueOnce(new Error("DM temporarily unavailable"));
  f.mount();
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "DM temporarily unavailable",
  );
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() =>
    expect(f.navigator.snapshot().entry.target).toMatchObject({
      kind: "conversation",
      channelId: dm,
    }),
  );
  expect(f.open).toHaveBeenLastCalledWith(
    [pollen],
    expect.any(AbortSignal),
    undefined,
  );
});

it("does not redirect to a namesake DM with a different verified recipient", async () => {
  const f = await fixture({ badRoster: true });
  f.open.mockRejectedValue(new Error("Cannot open the correct DM"));
  f.mount();
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Cannot open the correct DM",
  );
  expect(f.navigator.snapshot().entry.target).toEqual(page);
});

it("cannot redirect a visit after the owner navigates away", async () => {
  const f = await fixture({ existing: false });
  let finish!: (id: string) => void;
  f.open.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  f.mount();
  await waitFor(() => expect(f.open).toHaveBeenCalled());
  act(() => {
    void f.navigator.open({ version: 1, kind: "home" });
  });
  await act(async () => finish(dm));
  expect(f.navigator.snapshot().entry.target.kind).toBe("home");
});

it("waits for the shell's saved destination before opening the default DM", async () => {
  const f = await fixture();
  f.withoutVisit();
  await act(async () => {});
  expect(f.navigator.snapshot().entry.target).toEqual(page);
  expect(f.open).not.toHaveBeenCalled();
});

it("waits for archive evidence before leaving a saved page with a warm DM", async () => {
  const f = await fixture();
  f.updateChoices({ archives: { status: "loading", archived: [] } });
  f.mount();
  expect(f.navigator.snapshot().entry.target).toEqual(page);
  act(() =>
    f.updateChoices({
      archives: { status: "ready", archived: [pollen] },
      selectable: [],
      complete: false,
      status: "error",
      error: "Partial discovery",
    }),
  );
  expect(await screen.findByText("Partial discovery")).toBeVisible();
  expect(f.navigator.snapshot().entry.target).toEqual(page);
  expect(f.open).not.toHaveBeenCalled();
});

it("checks agent eligibility again on retry before opening a DM", async () => {
  const f = await fixture({ existing: false });
  f.open.mockRejectedValueOnce(new Error("Temporary failure"));
  f.mount();
  await screen.findByRole("alert");
  // The source has changed before the next subscription notification.
  f.updateChoices({ selectable: [] }, false);
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  // Either the chooser observes the removal or the retry rejects it first.
  expect(
    await screen.findByText(
      /This agent is no longer available in this community|Pollen is no longer here/,
    ),
  ).toBeVisible();
  expect(f.open).toHaveBeenCalledOnce();
});

it("claims the first-agent welcome only in the verified one-to-one DM", async () => {
  const f = await fixture();
  rememberFirstAgent(f.scope, {
    pubkey: pollen,
    relay: "wss://test.example",
    owner: f.viewer,
  });
  const list = f.session.channels.list();
  const original = list.channels.find((c) => c.id === dm);
  if (!original || !f.session.viewer) throw new Error("Missing DM or viewer");
  const group = {
    ...original,
    id: "group",
    members: [...(original.members ?? []), fizz],
  };
  const human = {
    ...original,
    id: "human",
    members: [f.session.viewer, fizz],
  };
  const snapshot = { ...list, channels: [group, human, original] };
  const session = {
    ...f.session,
    channels: { ...f.session.channels, list: () => snapshot },
  };
  function Intro({ id }: { id: string }) {
    return useFirstAgentIntroduction(session, f.scope, id);
  }
  const view = render(<Intro id="group" />);
  expect(screen.queryByRole("article")).toBeNull();
  view.rerender(<Intro id="human" />);
  expect(screen.queryByRole("article")).toBeNull();
  view.rerender(<Intro id={dm} />);
  expect(
    await screen.findByRole("article", { name: "Welcome to Buzz" }),
  ).toBeVisible();
});

it.each(["local", "relay"] as const)(
  "unhides a previously %s-hidden Bestie DM through directMessages.open before resolving",
  async (source) => {
    const f = await fixture({
      existing: true,
      relayHidden: source === "relay" ? [dm] : [],
    });
    if (source === "local") writeView(f.scope, "hidden-dms", [{ id: dm }]);
    const opened: string[] = [];
    disposals.push(
      f.session.directMessages.subscribeOpened((id) => opened.push(id)),
    );
    f.mount();
    await waitFor(() =>
      expect(f.navigator.snapshot().entry.target).toMatchObject({
        kind: "conversation",
        channelId: dm,
      }),
    );
    expect(f.open).toHaveBeenCalledWith(
      [pollen],
      expect.any(AbortSignal),
      undefined,
    );
    expect(opened).toEqual([dm]);
  },
);

it("preserves Back through the recovery chooser when leaving for Agents", async () => {
  const alpha = {
    version: 1,
    kind: "conversation",
    scope: { viewer: "a".repeat(64), communityOrigin: "https://test.example" },
    channelId: "alpha",
  } as const;
  const agentsPage = {
    version: 1,
    kind: "page",
    pluginId: "buzz.agents",
    pageId: "agents",
  } as const;
  const f = await fixture({
    existing: true,
    archived: true,
    initialTarget: alpha,
  });
  f.mount();
  act(() => {
    void f.navigator.open(page);
  });
  expect(
    await screen.findByRole("heading", { name: "Pollen is no longer here" }),
  ).toBeVisible();
  await waitFor(() => expect(f.navigator.snapshot().status).toBe("opened"));
  act(() => {
    void f.navigator.open(agentsPage);
  });
  expect(f.navigator.snapshot().entry.target).toEqual(agentsPage);
  act(() => {
    f.navigator.back();
  });
  expect(f.navigator.snapshot().entry.target).toEqual(page);
});

it.each(["settings", "join"] as const)(
  "preserves a covering %s dialog over delayed DM resolution and resumes on close",
  async (overlay) => {
    const f = await fixture({ existing: true, archivesStatus: "loading" });
    const ctx = new Context();
    disposals.push(() => ctx.fiber.dispose());
    const host = provideNavigation(ctx);
    host.attach();
    void host.navigation.open(page);
    const attempt = host.navigation.snapshot().attempt;
    const presentation = host.request(
      attempt,
      { valid: () => true, subscribe: () => () => {} },
      true,
    );
    render(
      <PinnedBestie
        relay={f.relay}
        navigator={host.navigation}
        navigation={presentation.request}
        agents={fakeAgents}
      />,
    );
    const cover: OpenTarget =
      overlay === "settings"
        ? { version: 1, kind: "settings", section: "appearance" }
        : {
            ...page,
            join: { viewer: f.viewer, visit: "v1" },
          };
    act(() => {
      void host.navigation.open(cover);
    });
    expect(host.navigation.snapshot().entry.target).toEqual(cover);
    act(() => {
      f.updateChoices({ archives: { status: "ready", archived: [] } });
    });
    await act(async () => {});
    // Overlay stays open instead of being dismissed by a fallback navigator.open().
    expect(host.navigation.snapshot().entry.target).toEqual(cover);
    act(() => {
      host.navigation.back();
    });
    await waitFor(() =>
      expect(host.navigation.snapshot().entry.id).toBe(attempt.entry.id),
    );
    act(() => {
      expect(presentation.resume(host.navigation.snapshot().attempt)).toBe(
        true,
      );
    });
    expect(host.navigation.snapshot().entry.target).toEqual({
      version: 1,
      kind: "conversation",
      scope: { viewer: f.viewer, communityOrigin: "https://test.example" },
      channelId: dm,
    });
  },
);
