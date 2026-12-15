// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentChoicesSnapshot } from "../../features/agents/choices";
import {
  AdoptExistingAgent,
  adoptionOpened,
  pendingAdoption,
  rememberAdoption,
} from "../../features/agents/adopt-existing-agent";
import type { Agent, Agents } from "../../features/agents/service";
import type { RelaySession } from "../../features/relay/session";
import {
  chooseDefaultAgent,
  clearDefaultAgent,
  savedAgentStore,
} from "../../features/solo/default-agent";
import { useFirstAgentWelcome } from "./FirstAgentWelcome";
import { BestieChooser } from "./BestieChooser";
import { readView } from "../../shared/view-state";
import { welcomedChat } from "./chat";
import { FIRST_AGENT_NAME, ONBOARDING_INSTRUCTIONS } from "./onboarding";

vi.mock("../agents/AgentCreateDialog", () => ({
  AgentCreateDialog: ({
    onCreated,
    onAdopted,
    onCreating,
    hostedInstructions,
    hostedName,
    firstAgent,
  }: {
    onCreated(agent: { pubkey: string }): void;
    onAdopted?(adopted: AdoptExistingAgent): void;
    onCreating?(): void;
    hostedInstructions?: string;
    hostedName?: string;
    firstAgent?: true;
  }) => (
    <>
      <button
        type="button"
        data-hosted-instructions={hostedInstructions}
        data-hosted-name={hostedName}
        data-first-agent={firstAgent}
        onClick={() => onCreated({ pubkey: pollen })}
      >
        Finish creation
      </button>
      <button type="button" onClick={() => onCreating?.()}>
        Start creation
      </button>
      <button
        type="button"
        onClick={() => onAdopted?.(new AdoptExistingAgent(pollen, "request-1"))}
      >
        Adopt existing
      </button>
    </>
  ),
}));

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const pollen = "b".repeat(64);
const instruction = "Choose an eligible agent or create a new one:";
const scope = "community:viewer";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const claim = { agent: pollen, channel: "dm", state: "pending" };
const welcomeType = (read: () => Promise<typeof claim | undefined>) => ({
  key: "test/hosted",
  remote: { welcome: { claim: vi.fn(read), enqueue: vi.fn() } },
});

function fixture(
  write: (agent: string | null) => Promise<void>,
  initial = [{ pubkey: pollen, name: "Pollen", managed: true }],
  place: Agent["place"] = "here",
  types: readonly unknown[] = empty,
  create: (input: unknown) => Promise<{ pubkey: string }> = async () => ({
    pubkey: pollen,
  }),
) {
  let selectable = initial;
  let savedChoice: string | null | undefined;
  const listeners = new Set<() => void>();
  const makeSnapshot = () =>
    ({
      status: "ready" as const,
      complete: true,
      pending: false,
      selectable,
      identities: selectable,
      definitions: [],
      archives: { status: "ready" as const, archived: [] },
      templates: {
        status: "ready" as const,
        complete: true,
        pending: false,
        identities: selectable,
        definitions: [],
      },
    }) as const;
  let choices: AgentChoicesSnapshot = makeSnapshot();
  const session = {
    mainAgent: { read: async () => savedChoice, write: vi.fn(write) },
    agentChoices: {
      snapshot: () => choices,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      retain: () => () => {},
      ensure: () => {},
      refresh: vi.fn(async () => {}),
    },
  } as unknown as RelaySession;
  const agents = {
    subscribe: () => () => {},
    snapshot: () => undefined,
    types: () => types,
    find: (pubkey: string) => ({ pubkey, place, type: "test/hosted" }),
    create: vi.fn(create),
  } as unknown as Agents;
  return {
    session,
    agents,
    /** Reads the account's Bestie as removed, as the page does before its
     * chooser opens. */
    recordRemoval: async () => {
      savedChoice = null;
      const saved = savedAgentStore(session, scope);
      const stop = saved.subscribe(() => {});
      await waitFor(() => expect(saved.recorded()).toBe(true));
      stop();
    },
    update: (patch: Partial<typeof choices>) => {
      choices = { ...choices, ...patch };
      for (const listener of listeners) listener();
    },
    removeChoice: () => {
      selectable = [];
      choices = makeSnapshot();
    },
    mount: (strict = false) => {
      const chooser = (
        <BestieChooser
          session={session}
          scope={scope}
          community="https://community.example"
          agents={agents}
        />
      );
      return render(strict ? <StrictMode>{chooser}</StrictMode> : chooser);
    },
  };
}

const empty: readonly never[] = [];

async function selectPollen() {
  const user = userEvent.setup();
  await user.click(screen.getByRole("combobox", { name: instruction }));
  await user.click(await screen.findByRole("option", { name: /^Pollen / }));
  return user;
}

it("searches namesakes, shows distinct identities, and selects with the keyboard", async () => {
  const other = "c".repeat(64);
  const f = fixture(async () => {}, [
    { pubkey: pollen, name: "Pollen", managed: true },
    { pubkey: other, name: "Pollen", managed: true },
    { pubkey: "d".repeat(64), name: "Fizz", managed: true },
  ]);
  f.mount();
  const user = userEvent.setup();
  const trigger = screen.getByRole("combobox", { name: instruction });
  await user.click(trigger);
  const search = await screen.findByRole("combobox", { name: "Search" });
  await user.type(search, "Nobody");
  expect(await screen.findByText("No matching agents.")).toBeVisible();
  expect(f.session.mainAgent?.write).not.toHaveBeenCalled();
  await user.clear(search);
  await user.type(search, "poll");
  await waitFor(() => {
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(2);
    expect(options[0]?.textContent).not.toBe(options[1]?.textContent);
  });
  await user.keyboard("{Escape}");
  await waitFor(() => expect(trigger).toHaveFocus());
  expect(f.session.mainAgent?.write).not.toHaveBeenCalled();
  await user.click(trigger);
  const reopened = await screen.findByRole("combobox", { name: "Search" });
  expect(reopened).toHaveValue("");
  await user.type(reopened, "poll");
  await user.keyboard("{ArrowDown}{End}{Enter}");
  await waitFor(() =>
    expect(f.session.mainAgent?.write).toHaveBeenCalledWith(other),
  );
  cleanup();
  render(<WelcomeEvidence />);
  expect(screen.getByLabelText("creation welcome")).toHaveTextContent("none");
});

it("holds the selected agent disabled until the account save settles", async () => {
  const gate = deferred();
  const f = fixture(async () => gate.promise);
  f.mount();
  await selectPollen();
  expect(f.session.mainAgent?.write).toHaveBeenCalledWith(pollen);
  expect(screen.getByRole("combobox", { name: instruction })).toBeDisabled();
  expect(screen.getByRole("status")).toHaveTextContent("Saving your agent…");
  gate.resolve();
  await waitFor(() =>
    expect(screen.getByRole("combobox", { name: instruction })).toBeEnabled(),
  );
});

it("keeps the chooser available when the account save fails", async () => {
  const f = fixture(async () => {
    throw new Error("save failed");
  });
  f.mount();
  await selectPollen();
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Your bestie couldn't be saved to your account. Try again.",
  );
  expect(screen.getByRole("combobox", { name: instruction })).toBeEnabled();
});

it("rejects a choice that became stale before selection", async () => {
  const f = fixture(async () => {});
  f.mount();
  const user = userEvent.setup();
  await user.click(screen.getByRole("combobox", { name: instruction }));
  const option = await screen.findByRole("option", { name: /^Pollen / });
  f.removeChoice();
  await user.click(option);
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "That agent is no longer available. Choose another.",
  );
  expect(f.session.mainAgent?.write).not.toHaveBeenCalled();
});

it.each(["hosted", "elsewhere"] as const)(
  "warns before saving an agent running %s and allows cancellation or confirmation",
  async (place) => {
    const f = fixture(async () => {}, undefined, place);
    f.mount();
    const user = await selectPollen();
    const dialog = await screen.findByRole("alertdialog", {
      name: "Use Pollen as your bestie?",
    });
    expect(dialog).toHaveAccessibleDescription(
      "Some bestie features aren’t available with remote agents.",
    );
    expect(f.session.mainAgent?.write).not.toHaveBeenCalled();
    // Initial focus and primary styling are independent: Enter still backs out.
    const cancel = within(dialog).getByRole("button", { name: "Cancel" });
    expect(cancel).toHaveAttribute("data-variant", "subtle");
    expect(
      within(dialog).getByRole("button", { name: "Use as bestie" }),
    ).toHaveAttribute("data-variant", "prominent");
    await waitFor(() => expect(cancel).toHaveFocus());
    await user.keyboard("{Enter}");
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(f.session.mainAgent?.write).not.toHaveBeenCalled();
    await selectPollen();
    await user.click(
      await screen.findByRole("button", { name: "Use as bestie" }),
    );
    await waitFor(() =>
      expect(f.session.mainAgent?.write).toHaveBeenCalledWith(pollen),
    );
  },
);

it("rechecks a remote agent's eligibility when its confirmation is accepted", async () => {
  const f = fixture(async () => {}, undefined, "hosted");
  f.mount();
  const user = await selectPollen();
  await screen.findByRole("alertdialog");
  f.removeChoice();
  await user.click(screen.getByRole("button", { name: "Use as bestie" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "That agent is no longer available. Choose another.",
  );
  expect(f.session.mainAgent?.write).not.toHaveBeenCalled();
});

it("keeps a remote choice open for retry after a save fails", async () => {
  const gate = deferred();
  let attempts = 0;
  const f = fixture(
    async () => {
      if (++attempts === 1) throw new Error("offline");
      await gate.promise;
    },
    undefined,
    "hosted",
  );
  f.mount();
  const user = await selectPollen();
  await user.click(
    await screen.findByRole("button", { name: "Use as bestie" }),
  );
  const dialog = await screen.findByRole("alertdialog");
  expect(await within(dialog).findByRole("alert")).toHaveTextContent(
    "Your bestie couldn't be saved to your account. Try again.",
  );
  await user.click(
    within(dialog).getByRole("button", { name: "Use as bestie" }),
  );
  try {
    expect(
      within(dialog).getByRole("button", { name: "Cancel" }),
    ).toBeDisabled();
    await user.keyboard("{Escape}");
    expect(dialog).toBeInTheDocument();
  } finally {
    gate.resolve();
  }
  await waitFor(() => expect(dialog).not.toBeInTheDocument());
  expect(f.session.mainAgent?.write).toHaveBeenCalledTimes(2);
});

it("warns after creating a hosted agent without automatically saving it as Bestie", async () => {
  const type = welcomeType(async () => claim);
  const f = fixture(async () => {}, undefined, "hosted", [type]);
  f.mount();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Create agent" }));
  const finish = screen.getByRole("button", { name: "Finish creation" });
  // Only a first agent starts with onboarding instructions and a name.
  expect(finish).not.toHaveAttribute("data-hosted-instructions");
  expect(finish).not.toHaveAttribute("data-hosted-name");
  expect(finish).not.toHaveAttribute("data-first-agent");
  expect(type.remote.welcome.claim).not.toHaveBeenCalled();
  await user.click(finish);
  await screen.findByRole("alertdialog", {
    name: "Use Pollen as your bestie?",
  });
  expect(f.session.agentChoices.refresh).toHaveBeenCalled();
  expect(f.session.mainAgent?.write).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Use as bestie" }));
  await waitFor(() =>
    expect(f.session.mainAgent?.write).toHaveBeenCalledWith(pollen),
  );
});

it("retries the handoff after agent creation refresh fails", async () => {
  const f = fixture(async () => {});
  vi.mocked(f.session.agentChoices.refresh)
    .mockRejectedValueOnce(new Error("inventory failed"))
    .mockResolvedValue(undefined);
  f.mount();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Create agent" }));
  await user.click(screen.getByRole("button", { name: "Finish creation" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "inventory failed",
  );
  expect(f.session.mainAgent?.write).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() =>
    expect(f.session.mainAgent?.write).toHaveBeenCalledWith(pollen),
  );
});

it("offers first-agent setup only after a complete successful inventory read", async () => {
  const f = fixture(async () => {}, []);
  f.update({ complete: false, pending: true });
  f.mount();
  expect(
    screen.queryByRole("heading", { name: "Create your first agent" }),
  ).not.toBeInTheDocument();
  expect(f.session.mainAgent?.write).not.toHaveBeenCalled();
  act(() => f.update({ pending: false, error: "Inventory unavailable" }));
  expect(screen.getByRole("alert")).toHaveTextContent("Inventory unavailable");
  expect(
    screen.queryByRole("heading", { name: "Create your first agent" }),
  ).not.toBeInTheDocument();
  act(() =>
    f.update({
      complete: true,
      pending: false,
      error: "",
      archives: { status: "loading", archived: [] },
    }),
  );
  expect(
    screen.queryByRole("heading", { name: "Create your first agent" }),
  ).not.toBeInTheDocument();
  act(() =>
    f.update({
      archives: {
        status: "error",
        archived: [],
        error: "Archives unavailable",
      },
    }),
  );
  expect(screen.getByRole("alert")).toHaveTextContent("Archives unavailable");
  expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
  act(() => f.update({ archives: { status: "ready", archived: [] } }));
  expect(
    screen.getByRole("heading", { name: "Create your first agent" }),
  ).toBeVisible();
  expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: "Finish creation" }),
  ).not.toBeInTheDocument();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Create an agent" }));
  const finish = screen.getByRole("button", { name: "Finish creation" });
  expect(finish).toBeVisible();
  expect(finish).toHaveAttribute(
    "data-hosted-instructions",
    ONBOARDING_INSTRUCTIONS,
  );
  expect(finish).toHaveAttribute("data-hosted-name", FIRST_AGENT_NAME);
  expect(finish).toHaveAttribute("data-first-agent", "true");
  expect(f.session.mainAgent?.write).not.toHaveBeenCalled();
});

const appearsOnRead = (f: ReturnType<typeof fixture>, read: number) => {
  let reads = 0;
  vi.mocked(f.session.agentChoices.refresh).mockImplementation(async () => {
    if (++reads < read) return;
    const pollenChoice = [{ pubkey: pollen, name: "Pollen", managed: true }];
    act(() => f.update({ selectable: pollenChoice, identities: pollenChoice }));
  });
  return () => reads;
};
const slow = { timeout: 5_000 };

it("opens the agent another device claimed, even if it appears only on a later read, instead of creating a second", async () => {
  const type = welcomeType(async () => claim);
  const f = fixture(async () => {}, [], "hosted", [type]);
  const reads = appearsOnRead(f, 2);
  f.mount();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Create an agent" }));
  await screen.findByRole(
    "alertdialog",
    { name: "Use Pollen as your bestie?" },
    slow,
  );
  expect(reads()).toBe(2);
  expect(type.remote.welcome.claim).toHaveBeenCalledWith(
    expect.objectContaining({ community: "wss://community.example" }),
  );
  expect(
    screen.queryByRole("button", { name: "Finish creation" }),
  ).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Use as bestie" }));
  await waitFor(() =>
    expect(f.session.mainAgent?.write).toHaveBeenCalledWith(pollen),
  );
  // Its greeting is in the claimed DM, which Bestie prefers once it verifies.
  expect(welcomedChat(scope, pollen)).toBe(claim.channel);
});

const greetedSolo = "55555555-5555-4555-8555-555555555555";
it.each([
  { greeted: "DM", answer: claim, chat: claim.channel },
  {
    greeted: "Solo",
    answer: { ...claim, channel: greetedSolo, solo: greetedSolo },
    chat: greetedSolo,
  },
])(
  "saves the claimed agent's greeted $greeted before a manual choice of it is kept, then retires its claim",
  async ({ answer, chat }) => {
    const type = welcomeType(async () => answer as never);
    const retire = vi.fn();
    Object.assign(type.remote, { retire });
    const f = fixture(async () => {}, [], "hosted", [type]);
    appearsOnRead(f, 2);
    const set = Storage.prototype.setItem;
    const full = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(function (this: Storage, key, value) {
        if (key.includes("bestie-owner-welcome")) throw new Error("full");
        return set.call(this, key, value);
      });
    f.mount();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Create an agent" }));
    expect(await screen.findByRole("alert", {}, slow)).toHaveTextContent(
      "couldn’t be saved",
    );
    const confirm = () =>
      user.click(
        within(
          screen.getByRole("alertdialog", {
            name: "Use Pollen as your bestie?",
          }),
        ).getByRole("button", { name: "Use as bestie" }),
      );
    await user.click(screen.getByRole("combobox", { name: instruction }));
    await user.click(await screen.findByRole("option", { name: /^Pollen / }));
    await confirm();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "couldn’t be saved",
    );
    expect(f.session.mainAgent?.write).not.toHaveBeenCalledWith(pollen);
    expect(retire).not.toHaveBeenCalled();

    full.mockRestore();
    await confirm();
    await waitFor(() =>
      expect(f.session.mainAgent?.write).toHaveBeenCalledWith(pollen),
    );
    expect(welcomedChat(scope, pollen)).toBe(chat);
    expect(retire).toHaveBeenCalledWith({
      community: "wss://community.example",
    });
  },
);

it("ends the active account's saved adoption, and only it, once a chooser opened after a restart picks its winner", async () => {
  const community = "wss://community.example";
  const mine = ["target", "owner", "Pollen", community] as const;
  const theirs = ["target", "other", "Pollen", community] as const;
  rememberAdoption(mine, pollen, "request-1");
  rememberAdoption(theirs, pollen, "request-2");
  // As the Builderlab adapter does, for its signed-in account.
  const opened = vi.fn(
    ({ pubkey, community }: { pubkey: string; community: string }) =>
      adoptionOpened(["target", "owner"], pubkey, community),
  );
  const type = { key: "test/hosted", remote: { opened } };
  const f = fixture(async () => {}, undefined, "hosted", [type]);
  f.mount();
  const user = await selectPollen();
  const confirm = screen.queryByRole("alertdialog", {
    name: "Use Pollen as your bestie?",
  });
  if (confirm)
    await user.click(
      within(confirm).getByRole("button", { name: "Use as bestie" }),
    );
  await waitFor(() =>
    expect(f.session.mainAgent?.write).toHaveBeenCalledWith(pollen),
  );
  expect(opened).toHaveBeenCalledWith({ pubkey: pollen, community });
  expect(pendingAdoption(mine)).toBeUndefined();
  expect(pendingAdoption(theirs)).toMatchObject({ pubkey: pollen });
});

it("retires the lost first-agent request once the claim of another device is chosen", async () => {
  const type = welcomeType(async () => claim);
  const retire = vi.fn();
  Object.assign(type.remote, { retire });
  const f = fixture(async () => {}, [], "hosted", [type]);
  appearsOnRead(f, 1);
  f.mount();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Create an agent" }));
  await screen.findByRole(
    "alertdialog",
    { name: "Use Pollen as your bestie?" },
    slow,
  );
  expect(retire).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Use as bestie" }));
  await waitFor(() =>
    expect(retire).toHaveBeenCalledWith({
      community: "wss://community.example",
    }),
  );
});

it("doesn't report an adopted claim as remembered when its greeted DM can't be saved, and a retry reuses the claim without creating anything", async () => {
  const type = welcomeType(async () => claim);
  const f = fixture(async () => {}, [], "hosted", [type]);
  appearsOnRead(f, 2);
  const set = Storage.prototype.setItem;
  const full = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(function (this: Storage, key, value) {
      if (key.includes("bestie-owner-welcome")) throw new Error("full");
      return set.call(this, key, value);
    });
  f.mount();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Create an agent" }));
  expect(await screen.findByRole("alert", {}, slow)).toHaveTextContent(
    "couldn’t be saved",
  );
  expect(welcomedChat(scope, pollen)).toBeUndefined();
  expect(f.session.mainAgent?.write).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Try again" })).toBeVisible();
  expect(
    screen.queryByRole("button", { name: "Create an agent" }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: "Finish creation" }),
  ).not.toBeInTheDocument();
  expect(type.remote.welcome.enqueue).not.toHaveBeenCalled();

  full.mockRestore();
  await user.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByRole(
    "alertdialog",
    { name: "Use Pollen as your bestie?" },
    slow,
  );
  expect(welcomedChat(scope, pollen)).toBe(claim.channel);
  await user.click(screen.getByRole("button", { name: "Use as bestie" }));
  await waitFor(() =>
    expect(f.session.mainAgent?.write).toHaveBeenCalledWith(pollen),
  );
  expect(
    screen.queryByRole("button", { name: "Finish creation" }),
  ).not.toBeInTheDocument();
  expect(type.remote.welcome.enqueue).not.toHaveBeenCalled();
  expect(type.remote.welcome.claim).toHaveBeenCalledTimes(1);
});

it("doesn't report an adopted claim as remembered when its greeted Solo can't be saved, and a retry reuses the claim without creating anything", async () => {
  const solo = "55555555-5555-4555-8555-555555555555";
  const type = welcomeType(
    async () => ({ ...claim, channel: solo, solo }) as never,
  );
  const f = fixture(async () => {}, [], "hosted", [type]);
  appearsOnRead(f, 2);
  const set = Storage.prototype.setItem;
  const full = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(function (this: Storage, key, value) {
      if (key.includes("bestie-owner-welcome")) throw new Error("full");
      return set.call(this, key, value);
    });
  f.mount();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Create an agent" }));
  expect(await screen.findByRole("alert", {}, slow)).toHaveTextContent(
    "couldn’t be saved",
  );
  expect(welcomedChat(scope, pollen)).toBeUndefined();
  expect(f.session.mainAgent?.write).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Try again" })).toBeVisible();
  expect(
    screen.queryByRole("button", { name: "Create an agent" }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: "Finish creation" }),
  ).not.toBeInTheDocument();
  expect(type.remote.welcome.enqueue).not.toHaveBeenCalled();

  full.mockRestore();
  await user.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByRole(
    "alertdialog",
    { name: "Use Pollen as your bestie?" },
    slow,
  );
  expect(welcomedChat(scope, pollen)).toBe(solo);
  await user.click(screen.getByRole("button", { name: "Use as bestie" }));
  await waitFor(() =>
    expect(f.session.mainAgent?.write).toHaveBeenCalledWith(pollen),
  );
  expect(
    screen.queryByRole("button", { name: "Finish creation" }),
  ).not.toBeInTheDocument();
  expect(type.remote.welcome.enqueue).not.toHaveBeenCalled();
  expect(type.remote.welcome.claim).toHaveBeenCalledTimes(1);
});

it("saves the agent another device won the first-agent reservation with, once it appears, without asking again", async () => {
  const f = fixture(async () => {}, [], "hosted");
  const reads = appearsOnRead(f, 2);
  f.mount();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Create an agent" }));
  await user.click(screen.getByRole("button", { name: "Adopt existing" }));
  await waitFor(
    () => expect(f.session.mainAgent?.write).toHaveBeenCalledWith(pollen),
    slow,
  );
  expect(reads()).toBe(2);
  expect(
    screen.queryByRole("button", { name: "Adopt existing" }),
  ).not.toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  // The winning device may never have asked for its greeting.
  cleanup();
  render(<WelcomeEvidence />);
  expect(await screen.findByLabelText("creation welcome")).toHaveTextContent(
    "welcome",
  );
});

it("keeps an adopted winner retryable while its greeting marker can't be saved, and saves it on Try again", async () => {
  const f = fixture(async () => {}, [], "hosted");
  appearsOnRead(f, 1);
  const set = Storage.prototype.setItem;
  const full = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(function (this: Storage, key, value) {
      if (key.includes("bestie-provider-welcome")) throw new Error("full");
      return set.call(this, key, value);
    });
  f.mount();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Create an agent" }));
  await user.click(screen.getByRole("button", { name: "Adopt existing" }));
  expect(await screen.findByRole("alert", undefined, slow)).toHaveTextContent(
    "greeting",
  );
  expect(f.session.mainAgent?.write).not.toHaveBeenCalled();
  full.mockRestore();
  await user.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(
    () => expect(f.session.mainAgent?.write).toHaveBeenCalledWith(pollen),
    slow,
  );
  expect(readView(scope, `bestie-provider-welcome.v1:${pollen}`, false)).toBe(
    true,
  );
});

const pendingFor = [
  "builderlab",
  "user",
  "Pollen",
  "wss://community.example",
] as const;
it("keeps an adopted winner pending while it is unavailable, and completes its adoption once it is chosen", async () => {
  expect(rememberAdoption(pendingFor, pollen, "request-1")).toBe(true);
  const f = fixture(async () => {}, [], "hosted");
  const reads = appearsOnRead(f, 4);
  f.mount();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Create an agent" }));
  await user.click(screen.getByRole("button", { name: "Adopt existing" }));
  await screen.findByRole("alert", undefined, slow);
  expect(f.session.mainAgent?.write).not.toHaveBeenCalled();
  expect(pendingAdoption(pendingFor)).toMatchObject({ pubkey: pollen });
  await user.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(
    () => expect(f.session.mainAgent?.write).toHaveBeenCalledWith(pollen),
    slow,
  );
  expect(reads()).toBeGreaterThanOrEqual(4);
  await waitFor(() => expect(pendingAdoption(pendingFor)).toBeUndefined());
});

// Its Bestie is gone from this community, so the chooser offers another.
const gone = "c".repeat(64);
it.each([
  {
    newer: "chosen and still saving",
    start: gone,
    change: (session: RelaySession) =>
      chooseDefaultAgent(session, scope, "d".repeat(64)),
    settles: false,
  },
  {
    newer: "removed",
    start: gone,
    change: (session: RelaySession) => clearDefaultAgent(session, scope),
    settles: true,
  },
  {
    newer: "changed, then chosen back",
    start: gone,
    change: async (session: RelaySession) => {
      await chooseDefaultAgent(session, scope, "d".repeat(64));
      await chooseDefaultAgent(session, scope, gone);
    },
    settles: true,
  },
  {
    newer: "chosen, then removed again",
    start: undefined,
    change: async (session: RelaySession) => {
      await chooseDefaultAgent(session, scope, "d".repeat(64));
      await clearDefaultAgent(session, scope);
    },
    settles: true,
  },
])(
  "keeps a Bestie $newer while the adopted agent's inventory is read, and the adoption pending",
  async ({ start, change, settles }) => {
    expect(rememberAdoption(pendingFor, pollen, "request-1")).toBe(true);
    const held = deferred();
    let writes = 0;
    const f = fixture(
      async () => {
        if (++writes === 2 && !settles) await held.promise;
      },
      [],
      "hosted",
    );
    if (start) await chooseDefaultAgent(f.session, scope, start);
    const inventory = deferred();
    vi.mocked(f.session.agentChoices.refresh).mockImplementation(async () => {
      await inventory.promise;
      const pollenChoice = [{ pubkey: pollen, name: "Pollen", managed: true }];
      act(() =>
        f.update({ selectable: pollenChoice, identities: pollenChoice }),
      );
    });
    f.mount();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Create an agent" }));
    await user.click(screen.getByRole("button", { name: "Adopt existing" }));
    await waitFor(() =>
      expect(f.session.agentChoices.refresh).toHaveBeenCalled(),
    );
    const changed = change(f.session);
    if (settles) await changed;
    const made = vi.mocked(f.session.mainAgent?.write)?.mock.calls.length ?? 0;
    inventory.resolve();
    await waitFor(() =>
      expect(document.querySelector('[aria-busy="true"]')).toBeNull(),
    );
    held.resolve();
    await changed;
    expect(f.session.mainAgent?.write).not.toHaveBeenCalledWith(pollen);
    expect(f.session.mainAgent?.write).toHaveBeenCalledTimes(made);
    expect(pendingAdoption(pendingFor)).toMatchObject({ pubkey: pollen });
  },
);

it("finishes an adoption the owner left the chooser during", async () => {
  const f = fixture(async () => {}, [], "hosted");
  appearsOnRead(f, 2);
  f.mount();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Create an agent" }));
  await user.click(screen.getByRole("button", { name: "Adopt existing" }));
  cleanup();
  await waitFor(
    () => expect(f.session.mainAgent?.write).toHaveBeenCalledWith(pollen),
    slow,
  );
});

it("offers Try again, never a second creation, while the adopted agent is missing", async () => {
  const f = fixture(async () => {}, [], "hosted");
  const reads = appearsOnRead(f, 4);
  f.mount();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Create an agent" }));
  await user.click(screen.getByRole("button", { name: "Adopt existing" }));
  expect(await screen.findByRole("alert", {}, slow)).toHaveTextContent(
    "isn’t available yet",
  );
  expect(reads()).toBe(3);
  expect(
    screen.queryByRole("button", { name: "Finish creation" }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: /^Create/ }),
  ).not.toBeInTheDocument();
  expect(f.session.mainAgent?.write).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() =>
    expect(f.session.mainAgent?.write).toHaveBeenCalledWith(pollen),
  );
});

it("adopts the agent the provider names now when the adopted agent stays missing on Try again", async () => {
  const sea = "e".repeat(64);
  let named: typeof claim | undefined;
  const f = fixture(async () => {}, [], "hosted", [
    welcomeType(async () => named),
  ]);
  f.mount();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Create an agent" }));
  await user.click(
    await screen.findByRole("button", { name: "Adopt existing" }),
  );
  expect(await screen.findByRole("alert", {}, slow)).toHaveTextContent(
    "isn’t available yet",
  );
  named = { ...claim, agent: sea };
  const seaChoice = [{ pubkey: sea, name: "Sea", managed: true }];
  vi.mocked(f.session.agentChoices.refresh).mockImplementation(async () =>
    act(() => f.update({ selectable: seaChoice, identities: seaChoice })),
  );
  await user.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByRole("alertdialog", { name: "Use Sea as your bestie?" });
  expect(f.session.mainAgent?.write).not.toHaveBeenCalled();
});

it.each([
  ["names no claim yet", async () => undefined],
  [
    "can't be read",
    async (): Promise<typeof claim | undefined> => {
      throw new Error("provider unreachable");
    },
  ],
])(
  "keeps the confirmed winner, and adopts it once it appears, when the provider's claim lookup %s",
  async (_, lookup) => {
    const f = fixture(async () => {}, [], "hosted", [welcomeType(lookup)]);
    f.mount();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Create an agent" }));
    await user.click(
      await screen.findByRole("button", { name: "Adopt existing" }),
    );
    expect(await screen.findByRole("alert", {}, slow)).toHaveTextContent(
      "isn’t available yet",
    );
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled(),
    );
    expect(
      screen.queryByRole("button", { name: /^Create/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Finish creation" }),
    ).not.toBeInTheDocument();
    expect(f.session.mainAgent?.write).not.toHaveBeenCalled();

    const pollenChoice = [{ pubkey: pollen, name: "Pollen", managed: true }];
    vi.mocked(f.session.agentChoices.refresh).mockImplementation(async () =>
      act(() =>
        f.update({ selectable: pollenChoice, identities: pollenChoice }),
      ),
    );
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect(f.session.mainAgent?.write).toHaveBeenCalledWith(pollen),
    );
  },
);

it.each([
  {
    newer: "chosen",
    branch: "the adopted agent appears",
    agent: pollen,
    held: "inventory",
    change: (session: RelaySession) =>
      chooseDefaultAgent(session, scope, "d".repeat(64)),
  },
  {
    newer: "removed",
    branch: "the provider's held claim names another",
    agent: "e".repeat(64),
    held: "claim",
    change: (session: RelaySession) => clearDefaultAgent(session, scope),
  },
])(
  "keeps a Bestie $newer while Try again reads, once $branch",
  async ({ agent, held, change }) => {
    let read = async (): Promise<typeof claim | undefined> => undefined;
    const f = fixture(async () => {}, [], "here", [welcomeType(() => read())]);
    await chooseDefaultAgent(f.session, scope, gone);
    f.mount();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Create an agent" }));
    await user.click(
      await screen.findByRole("button", { name: "Adopt existing" }),
    );
    expect(await screen.findByRole("alert", {}, slow)).toHaveTextContent(
      "isn’t available yet",
    );
    const reached = deferred();
    const released = deferred();
    const hold = async () => {
      reached.resolve();
      await released.promise;
    };
    let named = false;
    read = async () => {
      if (held === "claim") await hold();
      named = true;
      return { ...claim, agent };
    };
    const appears = [{ pubkey: agent, name: "Agent", managed: true }];
    vi.mocked(f.session.agentChoices.refresh).mockImplementation(async () => {
      if (held === "inventory") await hold();
      else if (!named) return;
      act(() => f.update({ selectable: appears, identities: appears }));
    });
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await reached.promise;
    await change(f.session);
    const made = vi.mocked(f.session.mainAgent?.write)?.mock.calls.length ?? 0;
    released.resolve();
    await waitFor(() =>
      expect(document.querySelector('[aria-busy="true"]')).toBeNull(),
    );
    expect(f.session.mainAgent?.write).not.toHaveBeenCalledWith(agent);
    expect(f.session.mainAgent?.write).toHaveBeenCalledTimes(made);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  },
);

it("offers Try again, not a second agent, while a claimed agent is missing", async () => {
  const f = fixture(async () => {}, [], "hosted", [
    welcomeType(async () => claim),
  ]);
  const reads = appearsOnRead(f, 4);
  f.mount();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Create an agent" }));
  expect(await screen.findByRole("alert", {}, slow)).toHaveTextContent(
    "isn’t available yet",
  );
  expect(reads()).toBe(3);
  expect(
    screen.queryByRole("button", { name: "Finish creation" }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: /^Create/ }),
  ).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByRole("alertdialog", {
    name: "Use Pollen as your bestie?",
  });
  expect(f.session.mainAgent?.write).not.toHaveBeenCalled();
});

it.each([
  ["no claim", async () => undefined],
  [
    "a provider without the route",
    async (): Promise<undefined> => {
      throw new Error("HTTP 404");
    },
  ],
])("creates the first agent when there is %s", async (_, read) => {
  const f = fixture(async () => {}, [], "here", [welcomeType(read)]);
  f.mount();
  await userEvent
    .setup()
    .click(screen.getByRole("button", { name: "Create an agent" }));
  expect(
    await screen.findByRole("button", { name: "Finish creation" }),
  ).toHaveAttribute("data-hosted-name", FIRST_AGENT_NAME);
  expect(f.session.mainAgent?.write).not.toHaveBeenCalled();
});

function WelcomeEvidence({ scope = "community:viewer" }: { scope?: string }) {
  const welcome = useFirstAgentWelcome(scope, pollen, "verified-dm");
  return (
    <output aria-label="creation welcome">
      {welcome ? "welcome" : "none"}
    </output>
  );
}

it("retains first-creation intent through inventory changes and refresh/save retry, scoped to its owner", async () => {
  let saves = 0;
  const f = fixture(async () => {
    if (++saves === 1) throw new Error("account offline");
  }, []);
  vi.mocked(f.session.agentChoices.refresh).mockRejectedValueOnce(
    new Error("inventory offline"),
  );
  f.mount();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Create an agent" }));
  act(() =>
    f.update({
      selectable: [{ pubkey: pollen, name: "Pollen", managed: true }],
      identities: [{ pubkey: pollen, name: "Pollen", managed: true }],
    }),
  );
  await user.click(screen.getByRole("button", { name: "Finish creation" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "inventory offline",
  );
  await user.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "couldn't be saved",
  );
  await user.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() =>
    expect(f.session.mainAgent?.write).toHaveBeenCalledTimes(2),
  );
  cleanup();
  const evidence = render(<WelcomeEvidence />);
  expect(await screen.findByLabelText("creation welcome")).toHaveTextContent(
    "welcome",
  );
  evidence.rerender(<WelcomeEvidence scope="another-community:viewer" />);
  expect(screen.getByLabelText("creation welcome")).toHaveTextContent("none");
  evidence.rerender(<WelcomeEvidence />);
  expect(screen.getByLabelText("creation welcome")).toHaveTextContent(
    "welcome",
  );
});

it("does not welcome a new agent as the first when an existing identity is archived", async () => {
  const f = fixture(async () => {}, []);
  f.update({
    identities: [{ pubkey: "c".repeat(64), name: "Old agent", managed: false }],
  });
  f.mount();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Create an agent" }));
  act(() =>
    f.update({
      selectable: [{ pubkey: pollen, name: "Pollen", managed: true }],
    }),
  );
  await user.click(screen.getByRole("button", { name: "Finish creation" }));
  await waitFor(() =>
    expect(f.session.mainAgent?.write).toHaveBeenCalledWith(pollen),
  );
  cleanup();
  render(<WelcomeEvidence />);
  expect(screen.getByLabelText("creation welcome")).toHaveTextContent("none");
});

it("keeps a Bestie chosen after creation started, even when the adopted agent arrives later", async () => {
  const f = fixture(async () => {}, [], "hosted");
  appearsOnRead(f, 1);
  f.mount();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Create an agent" }));
  await user.click(screen.getByRole("button", { name: "Start creation" }));
  await chooseDefaultAgent(f.session, scope, "d".repeat(64));
  vi.mocked(f.session.mainAgent?.write)?.mockClear();
  await user.click(screen.getByRole("button", { name: "Adopt existing" }));
  await waitFor(() =>
    expect(document.querySelector('[aria-busy="true"]')).toBeNull(),
  );
  expect(f.session.mainAgent?.write).not.toHaveBeenCalledWith(pollen);
});

/** A hosted type whose provider can make the owner's first agent now, or
 * can't when `readiness` says so. */
const eligibleType = (
  read: () => Promise<typeof claim | undefined> = async () => undefined,
  readiness: "ready" | "checking" | "attention" = "ready",
  newCustomer = true,
) => {
  const listeners = new Set<() => void>();
  let state = { readiness };
  const type = welcomeType(read);
  const firstJoin = vi.fn(async () => newCustomer);
  return {
    ...type,
    remote: { welcome: { ...type.remote.welcome, firstJoin } },
    title: "Hosted",
    startingConfig: async () => ({ model: "default" }),
    adopt: (carry: { instructions?: string }, config: object) => ({
      ...config,
      instructions: carry.instructions,
    }),
    provider: {
      snapshot: () => state,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      check: () => {},
    },
    becomes(next: typeof readiness) {
      state = { readiness: next };
      for (const listener of listeners) act(() => listener());
    },
  };
};

it("sets up an eligible owner's first hosted agent and opens it, with no setup, choice or confirmation", async () => {
  const type = eligibleType();
  const f = fixture(async () => {}, [], "hosted", [type]);
  appearsOnRead(f, 1);
  f.mount();
  await waitFor(() =>
    expect(f.session.mainAgent?.write).toHaveBeenCalledWith(pollen),
  );
  expect(f.agents.create).toHaveBeenCalledTimes(1);
  expect(f.agents.create).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "test/hosted",
      name: FIRST_AGENT_NAME,
      firstAgent: true,
      community: "https://community.example",
      config: { model: "default", instructions: ONBOARDING_INSTRUCTIONS },
      picture: expect.stringMatching(/^https:/),
    }),
  );
  expect(FIRST_AGENT_NAME).toBe("Your agent");
  expect(type.remote.welcome.claim).toHaveBeenCalledWith(
    expect.objectContaining({ community: "wss://community.example" }),
  );
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: "Create an agent" }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: "Finish creation" }),
  ).not.toBeInTheDocument();
  expect(readView(scope, `bestie-provider-welcome.v1:${pollen}`, false)).toBe(
    true,
  );
});

it("opens the first agent another device already set up instead of creating a second, without asking", async () => {
  const type = eligibleType(async () => claim);
  const f = fixture(async () => {}, [], "hosted", [type]);
  appearsOnRead(f, 1);
  f.mount();
  await waitFor(() =>
    expect(f.session.mainAgent?.write).toHaveBeenCalledWith(pollen),
  );
  expect(f.agents.create).not.toHaveBeenCalled();
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  expect(welcomedChat(scope, pollen)).toBe(claim.channel);
});

it("adopts the first agent another device won while this one was creating, without asking", async () => {
  const type = eligibleType();
  const f = fixture(
    async () => {},
    [],
    "hosted",
    [type],
    async () => {
      throw new AdoptExistingAgent(pollen, "request-1", "dm-won");
    },
  );
  appearsOnRead(f, 1);
  f.mount();
  await waitFor(() =>
    expect(f.session.mainAgent?.write).toHaveBeenCalledWith(pollen),
  );
  expect(f.agents.create).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  expect(welcomedChat(scope, pollen)).toBe("dm-won");
});

it("keeps a failed first setup on Try again, which resumes the same first agent", async () => {
  const type = eligibleType();
  let attempts = 0;
  const f = fixture(
    async () => {},
    [],
    "hosted",
    [type],
    async () => {
      if (++attempts === 1) throw new Error("Builderlab is unavailable");
      return { pubkey: pollen };
    },
  );
  appearsOnRead(f, 1);
  f.mount();
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Builderlab is unavailable",
  );
  expect(
    screen.getByRole("heading", { name: "Your agent isn’t ready yet" }),
  ).toBeVisible();
  expect(
    screen.queryByRole("button", { name: "Create an agent" }),
  ).not.toBeInTheDocument();
  expect(f.session.mainAgent?.write).not.toHaveBeenCalled();
  await userEvent
    .setup()
    .click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() =>
    expect(f.session.mainAgent?.write).toHaveBeenCalledWith(pollen),
  );
  expect(f.agents.create).toHaveBeenCalledTimes(2);
  expect(vi.mocked(f.agents.create).mock.calls[1]?.[0]).toMatchObject({
    name: FIRST_AGENT_NAME,
    firstAgent: true,
  });
});

it("waits for a checking provider, then sets the first agent up once it is ready", async () => {
  const type = eligibleType(undefined, "checking");
  const f = fixture(async () => {}, [], "hosted", [type]);
  appearsOnRead(f, 1);
  f.mount();
  expect(
    screen.getByRole("heading", { name: "Getting started" }),
  ).toBeVisible();
  expect(
    screen.queryByRole("button", { name: "Create an agent" }),
  ).not.toBeInTheDocument();
  expect(document.body).not.toHaveTextContent(/bestie/i);
  expect(f.agents.create).not.toHaveBeenCalled();
  type.becomes("ready");
  await waitFor(() =>
    expect(f.session.mainAgent?.write).toHaveBeenCalledWith(pollen),
  );
  expect(f.agents.create).toHaveBeenCalledTimes(1);
});

it.each([
  {
    case: "an account that can't use hosted agents",
    types: () => [eligibleType(undefined, "attention")],
  },
  { case: "local-only types", types: () => [] },
])("leaves first setup to the owner for $case", async ({ types }) => {
  const f = fixture(async () => {}, [], "here", types());
  f.mount();
  expect(
    await screen.findByRole("button", { name: "Create an agent" }),
  ).toBeVisible();
  expect(f.agents.create).not.toHaveBeenCalled();
  expect(f.session.mainAgent?.write).not.toHaveBeenCalled();
});

it("creates nothing for an owner whose agent the provider doesn't hold, and lets them choose it", async () => {
  const type = eligibleType();
  const f = fixture(async () => {}, undefined, "hosted", [type]);
  f.mount();
  expect(
    await screen.findByRole("combobox", { name: instruction }),
  ).toBeInTheDocument();
  await waitFor(() => expect(type.remote.welcome.claim).toHaveBeenCalled());
  await act(async () => {});
  expect(
    screen.getByRole("combobox", { name: instruction }),
  ).toBeInTheDocument();
  expect(f.agents.create).not.toHaveBeenCalled();
  expect(f.session.mainAgent?.write).not.toHaveBeenCalled();
});

it("sets up one first agent even when its setup starts twice, as in Strict Mode", async () => {
  const type = eligibleType();
  const f = fixture(async () => {}, [], "hosted", [type]);
  appearsOnRead(f, 1);
  f.mount(true);
  await waitFor(() =>
    expect(f.session.mainAgent?.write).toHaveBeenCalledWith(pollen),
  );
  expect(f.agents.create).toHaveBeenCalledTimes(1);
});

it("leaves a returning customer's first setup to them, even through the signup screen, and manual creation still works", async () => {
  const type = eligibleType(undefined, "ready", false);
  const f = fixture(async () => {}, [], "hosted", [type]);
  f.mount();
  const create = await screen.findByRole("button", { name: "Create an agent" });
  expect(type.remote.welcome.firstJoin).toHaveBeenCalledWith(
    expect.objectContaining({ community: "wss://community.example" }),
  );
  expect(f.agents.create).not.toHaveBeenCalled();
  expect(f.session.mainAgent?.write).not.toHaveBeenCalled();
  await userEvent.setup().click(create);
  expect(
    screen.getByRole("button", { name: "Finish creation" }),
  ).toHaveAttribute("data-first-agent", "true");
  expect(type.remote.welcome.firstJoin).toHaveBeenCalledTimes(1);
});

it("asks a provider that can't confirm a first join nothing, and sets nothing up", async () => {
  const type = eligibleType();
  type.remote.welcome.firstJoin.mockRejectedValue(new Error("offline"));
  const f = fixture(async () => {}, [], "hosted", [type]);
  f.mount();
  expect(
    await screen.findByRole("button", { name: "Create an agent" }),
  ).toBeVisible();
  expect(f.agents.create).not.toHaveBeenCalled();
});

it("keeps a Bestie removal: an owner who removed theirs sets the first agent up themselves", async () => {
  const type = eligibleType();
  const f = fixture(async () => {}, [], "hosted", [type]);
  await f.recordRemoval();
  f.mount();
  expect(
    await screen.findByRole("button", { name: "Create an agent" }),
  ).toBeVisible();
  expect(type.remote.welcome.firstJoin).not.toHaveBeenCalled();
  expect(f.agents.create).not.toHaveBeenCalled();
});
