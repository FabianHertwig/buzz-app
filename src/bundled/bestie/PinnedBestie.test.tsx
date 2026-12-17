// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useSyncExternalStore } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { readyAgentChoices } from "../../features/agents/test-fakes";
import type { Agents } from "../../features/agents/service";
import { createNavigationController } from "../../features/navigation/controller";
import { createMemoryHistory } from "../../features/navigation/history";
import type { PageNavigation } from "../../features/navigation/service";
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
import {
  rememberFirstAgent,
  useFirstAgentIntroduction,
} from "./FirstAgentWelcome";
import { PinnedBestie } from "./PinnedBestie";

const disposals: (() => void)[] = [];
afterEach(() => {
  cleanup();
  for (const dispose of disposals.splice(0)) dispose();
  localStorage.clear();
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

async function fixture({
  existing = true,
  failedDiscovery = false,
  badRoster = false,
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
  let choiceState: typeof choices = failedDiscovery
    ? {
        ...choices,
        selectable: [],
        complete: false,
        status: "error" as const,
        error: "Discovery unavailable",
      }
    : choices;
  const listeners = new Set<() => void>();
  const session = {
    ...owner.session,
    agentChoices: {
      snapshot: () => choiceState,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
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
  const controller = createNavigationController(createMemoryHistory(page));
  disposals.push(controller.dispose);
  const navigator = controller.navigation;
  function Harness() {
    const { attempt, entry } = useSyncExternalStore(
      navigator.subscribe,
      navigator.snapshot,
    );
    const saved = useSavedAgent(session, scope);
    const navigation = {
      entryId: entry.id,
      openingId: entry.id,
      target: entry.target,
      signal: attempt.signal,
      resolve: (target) => controller.resolve(attempt, target),
    } as PageNavigation;
    return (
      <>
        <output aria-label="Saved Bestie">{saved}</output>
        {entry.target.kind === "page" && (
          <PinnedBestie
            relay={relay}
            navigator={navigator}
            navigation={navigation}
            agents={{} as Agents}
          />
        )}
      </>
    );
  }
  return {
    open,
    navigator,
    session,
    scope,
    updateChoices(patch: Partial<typeof choices>, notify = true) {
      choiceState = { ...choiceState, ...patch };
      if (notify) for (const listener of listeners) listener();
    },
    mount: () => render(<Harness />),
    withoutVisit: () =>
      render(
        <PinnedBestie
          relay={relay}
          navigator={navigator}
          agents={{} as Agents}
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
  expect(await screen.findByRole("alert")).toHaveTextContent(
    /no longer available/,
  );
  expect(f.open).toHaveBeenCalledOnce();
});

it("claims the first-agent welcome only in the verified one-to-one DM", async () => {
  const f = await fixture();
  rememberFirstAgent(f.scope, pollen);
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
