// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Agent, AgentViewProps } from "../../features/agents/service";
import { approve, approved, type Config, DEFAULT_CONFIG } from "./config";
import { READY } from "./harness";
import { launchKey, modelCache } from "./models";
import { AcpRuntime } from "./runtime";
import { type Conversation, createTabs, type TabsRuntime } from "./tabs";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

function fakeRuntime(over: Partial<TabsRuntime> = {}): TabsRuntime {
  return {
    subscribe: () => () => {},
    conversations: () => [],
    replays: () => undefined,
    transcript: async () => undefined,
    ...over,
  };
}

const start: Config = {
  ...DEFAULT_CONFIG,
  command: "cursor-agent",
  args: ["acp"],
  env: { CURSOR_API_KEY: "hunter2", PATH: "/opt/bin" },
};

function mount(
  check = vi.fn(async (_: Config) => READY),
  initial = start,
  failing = 0,
  /** Saves wait for it, when given. */
  gate?: Promise<void>,
) {
  const { SettingsTab } = createTabs({
    check,
    cache: modelCache(localStorage),
    runtime: fakeRuntime(),
  });
  const saves: Config[] = [];
  let failures = failing;
  // Saves made elsewhere, such as in another open panel.
  let outside: (next: Config) => void = () => undefined;
  function Host() {
    const [config, setConfig] = useState(initial);
    outside = setConfig;
    return (
      <SettingsTab
        agent={{ config } as Agent<Config>}
        save={async (next) => {
          await gate;
          if (failures-- > 0) throw new Error("disk full");
          saves.push(next);
          setConfig(next);
        }}
      />
    );
  }
  render(<Host />);
  return { saves, check, outside: (next: Config) => act(() => outside(next)) };
}

it("confirms the exact launch without showing env values other than PATH", async () => {
  const { saves, check } = mount();
  expect(screen.getByRole("button", { name: "Check" })).toBeDisabled();
  await userEvent.click(
    screen.getByRole("button", { name: "Confirm command" }),
  );
  const dialog = await screen.findByRole("dialog");
  expect(dialog).toHaveTextContent('["cursor-agent","acp"]');
  expect(dialog).toHaveTextContent("CURSOR_API_KEY");
  expect(dialog).toHaveTextContent("PATH=/opt/bin");
  expect(dialog).not.toHaveTextContent("hunter2");
  await userEvent.click(screen.getByRole("button", { name: "Confirm" }));
  await waitFor(() => expect(saves).toHaveLength(1));
  expect(await approved(saves[0] as Config)).toBe(true);
  const checkButton = screen.getByRole("button", { name: "Check" });
  await waitFor(() => expect(checkButton).toBeEnabled());
  await userEvent.click(checkButton);
  expect(check).toHaveBeenCalledWith(saves[0]);
  expect(await screen.findByRole("status")).toHaveTextContent(READY);
});

it("keeps keyboard focus on Confirm command after confirming, and Tab goes on to Check", async () => {
  const { saves } = mount();
  const trigger = screen.getByRole("button", { name: "Confirm command" });
  trigger.focus();
  await userEvent.keyboard("{Enter}");
  const confirm = await screen.findByRole("button", { name: "Confirm" });
  confirm.focus();
  await userEvent.keyboard("{Enter}");
  await waitFor(() => expect(saves).toHaveLength(1));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(trigger).toHaveFocus());
  await userEvent.tab();
  expect(screen.getByRole("button", { name: "Check" })).toHaveFocus();
});

it("drops the approval when a launch setting is saved changed", async () => {
  const { saves } = mount();
  await userEvent.click(
    screen.getByRole("button", { name: "Confirm command" }),
  );
  await userEvent.click(await screen.findByRole("button", { name: "Confirm" }));
  await waitFor(() => expect(saves).toHaveLength(1));
  const args = screen.getByRole("textbox", { name: "Arguments" });
  await userEvent.type(args, "\n--force");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(saves).toHaveLength(2));
  expect(saves[1]).toMatchObject({ args: ["acp", "--force"], approval: "" });
  expect(screen.getByRole("button", { name: "Check" })).toBeDisabled();
});

it("won't save a reserved env name, and says so once the field is left", async () => {
  const { saves } = mount();
  await userEvent.click(screen.getByRole("button", { name: "Add variable" }));
  const name = screen.getByRole("textbox", { name: "Name of variable 3" });
  expect(name).toHaveFocus();
  await userEvent.type(name, "BUZZ_PRIVATE_KEY");
  // Not while typing.
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  // Moving within the Environment group doesn't leave it.
  await userEvent.tab();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("textbox", { name: "Workspace" }));
  expect(screen.getByRole("alert")).toHaveTextContent("reserved for Buzz");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(saves).toHaveLength(0);
});

it("won't save a value with no name or a name set twice", async () => {
  const { saves } = mount();
  await userEvent.click(screen.getByRole("button", { name: "Add variable" }));
  await userEvent.type(
    screen.getByRole("textbox", { name: "Name of variable 3" }),
    "PATH",
  );
  await userEvent.click(screen.getByRole("button", { name: "Add variable" }));
  await userEvent.type(screen.getByLabelText("Value of variable 4"), "orphan");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Name every variable that has a value. `PATH` is set more than once.",
  );
  expect(saves).toHaveLength(0);
});

it("shows one error when PATH and Path are both set", async () => {
  const { saves } = mount();
  await userEvent.click(screen.getByRole("button", { name: "Add variable" }));
  await userEvent.type(
    screen.getByRole("textbox", { name: "Name of variable 3" }),
    "Path",
  );
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(screen.getByRole("alert")).toHaveTextContent(
    /^`PATH` is set more than once\.$/,
  );
  expect(saves).toHaveLength(0);
});

it.each([
  ["Path", "PATH"],
  ["Path", "Path"],
])("shows the PATH error once with rows PATH, %s and %s", async (...added) => {
  mount();
  for (const [row, name] of [
    [3, added[0]],
    [4, added[1]],
  ] as const) {
    await userEvent.click(screen.getByRole("button", { name: "Add variable" }));
    await userEvent.type(
      screen.getByRole("textbox", { name: `Name of variable ${row}` }),
      name,
    );
  }
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(screen.getByRole("alert")).toHaveTextContent(
    /^`PATH` is set more than once\.$/,
  );
});

it("shows no error for valid settings on Windows", () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
  try {
    mount();
    for (const name of ["Command", "Workspace"])
      expect(screen.getByRole("textbox", { name })).not.toBeInvalid();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  } finally {
    vi.restoreAllMocks();
  }
});

it("keeps a failed confirmation in the dialog, where it can be retried", async () => {
  const { saves } = mount(undefined, start, 1);
  await userEvent.click(
    screen.getByRole("button", { name: "Confirm command" }),
  );
  const dialog = await screen.findByRole("dialog");
  await userEvent.click(
    within(dialog).getByRole("button", { name: "Confirm" }),
  );
  expect(await within(dialog).findByRole("alert")).toHaveTextContent(
    "disk full",
  );
  expect(saves).toHaveLength(0);
  await userEvent.click(
    within(dialog).getByRole("button", { name: "Confirm" }),
  );
  await waitFor(() => expect(saves).toHaveLength(1));
  await waitFor(() =>
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
  );
  expect(await approved(saves[0] as Config)).toBe(true);
});

it("shows Check pending on Check, and its failure apart from readiness", async () => {
  let finish!: (text: string) => void;
  const check = vi.fn(
    (_: Config) => new Promise<string>((resolve) => (finish = resolve)),
  );
  mount(check, await approve(start));
  const button = screen.getByRole("button", { name: "Check" });
  await waitFor(() => expect(button).toBeEnabled());
  await userEvent.click(button);
  expect(button).toHaveAttribute("aria-busy", "true");
  // Nothing is changed, so there is no Save to show busy.
  expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  finish("cursor-agent wasn't found");
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Check failed: cursor-agent wasn't found",
  );
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
});

it("won't save a new launch while Check runs, so its result stays current", async () => {
  let finish!: (text: string) => void;
  const check = vi.fn(
    (_: Config) => new Promise<string>((resolve) => (finish = resolve)),
  );
  const { saves } = mount(check, await approve(start));
  const button = screen.getByRole("button", { name: "Check" });
  await waitFor(() => expect(button).toBeEnabled());
  await userEvent.click(button);
  await userEvent.type(
    screen.getByRole("textbox", { name: "Arguments" }),
    "{End}\n--force",
  );
  // Save waits out the Check, and so does a submit some other way.
  expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  fireEvent.submit(
    screen
      .getByRole("textbox", { name: "Arguments" })
      .closest("form") as HTMLFormElement,
  );
  expect(saves).toHaveLength(0);
  finish(READY);
  expect(await screen.findByRole("status")).toHaveTextContent(READY);
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(saves).toHaveLength(1));
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
});

it("offers the models a launch has shown, with efforts only once selected", async () => {
  const value = await approve(start);
  const cache = modelCache(localStorage);
  cache.record(
    launchKey(value) as string,
    {
      model: {
        id: "model",
        currentValue: "a",
        options: [
          { value: "a", name: "Model A" },
          { value: "b", name: "Model B" },
        ],
      },
      effort: {
        id: "effort",
        currentValue: "low",
        options: [{ value: "low", name: "Low" }],
      },
    } as never,
  );
  const { SettingsTab } = createTabs({
    check: vi.fn(),
    cache,
    runtime: fakeRuntime(),
  });
  function Host() {
    const [config, setConfig] = useState<Config>({ ...value, model: "b" });
    return (
      <SettingsTab
        agent={{ config } as Agent<Config>}
        save={async (next) => setConfig(next)}
      />
    );
  }
  render(<Host />);
  expect(screen.getByRole("combobox", { name: "Model" })).toBeInTheDocument();
  // Model B was never selected, so no efforts are borrowed from A.
  expect(screen.queryByRole("combobox", { name: "Thinking" })).toBeNull();
});

it("lists conversations and says when the harness can't replay them", async () => {
  const rows: Conversation[] = [
    {
      key: "c1/r1",
      channelId: "c1",
      root: "r1",
      at: 1,
      status: "Idle",
      replayable: true,
    },
  ];
  const { HistoryTab } = createTabs({
    check: vi.fn(),
    cache: modelCache(localStorage),
    runtime: fakeRuntime({ conversations: () => rows, replays: () => false }),
  });
  render(
    <HistoryTab
      agent={{ key: "p1", pubkey: "p1", config: start } as Agent<Config>}
      save={async () => {}}
    />,
  );
  expect(screen.getByText(/thread r1/)).toBeInTheDocument();
  expect(
    screen.getByText("This harness can't replay its transcripts."),
  ).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Transcript" })).toBeNull();
});

it("reads an open transcript again when its session's work ends", async () => {
  let rows: Conversation[] = [
    {
      key: "c1",
      channelId: "c1",
      at: 1,
      status: "Working",
      session: "s1",
      replayable: true,
    },
  ];
  const listeners = new Set<() => void>();
  const transcript = vi.fn(async () => ({ turns: [] }));
  const { HistoryTab } = createTabs({
    check: vi.fn(),
    cache: modelCache(localStorage),
    runtime: fakeRuntime({
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      conversations: () => rows,
      transcript,
    }),
  });
  render(
    <HistoryTab
      agent={{ key: "p1", pubkey: "p1", config: start } as Agent<Config>}
      save={async () => {}}
    />,
  );
  await userEvent.click(screen.getByRole("button", { name: "Transcript" }));
  await waitFor(() => expect(transcript).toHaveBeenCalledTimes(1));
  act(() => {
    rows = [{ ...(rows[0] as Conversation), status: "Idle" }];
    for (const listener of listeners) listener();
  });
  await waitFor(() => expect(transcript).toHaveBeenCalledTimes(2));
});

it("says when an open transcript is missing earlier sessions", async () => {
  const rows: Conversation[] = [
    { key: "c1", channelId: "c1", at: 1, replayable: true },
  ];
  const { HistoryTab } = createTabs({
    check: vi.fn(),
    cache: modelCache(localStorage),
    runtime: fakeRuntime({
      conversations: () => rows,
      transcript: async () => ({ turns: [], missing: 1 }),
    }),
  });
  render(
    <HistoryTab
      agent={{ key: "p1", pubkey: "p1", config: start } as Agent<Config>}
      save={async () => {}}
    />,
  );
  await userEvent.click(screen.getByRole("button", { name: "Transcript" }));
  expect(await screen.findByText(/this history is incomplete/)).toBeTruthy();
});

it("mounts Settings and History on the real runtime, which React calls unbound", () => {
  const runtime = new AcpRuntime(
    {} as never,
    () => undefined,
    {} as never,
    undefined,
    undefined,
    localStorage,
  );
  const { SettingsTab, HistoryTab } = createTabs({
    check: vi.fn(),
    cache: modelCache(localStorage),
    runtime,
  });
  const agent = { key: "p1", pubkey: "p1", config: start } as Agent<Config>;
  render(<SettingsTab agent={agent} save={async () => {}} />);
  render(<HistoryTab agent={agent} save={async () => {}} />);
  expect(screen.getByRole("button", { name: "Confirm command" })).toBeVisible();
});

describe("History focus", () => {
  const row = (key: string): Conversation => ({
    key,
    channelId: key,
    at: 1,
    replayable: true,
  });
  function history(
    transcript: TabsRuntime["transcript"],
    rows = [row("c1"), row("c2")],
    props: Partial<AgentViewProps<Config>> = {},
    replays: TabsRuntime["replays"] = () => undefined,
  ) {
    const runtime = fakeRuntime({
      conversations: () => rows,
      transcript,
      replays,
    });
    const { HistoryTab } = createTabs({
      check: vi.fn(),
      cache: modelCache(localStorage),
      runtime,
    });
    render(
      <HistoryTab
        agent={{ key: "p1", pubkey: "p1", config: start } as Agent<Config>}
        save={async () => {}}
        {...props}
      />,
    );
    return rows;
  }
  const actions = () => screen.getAllByRole("button", { name: "Transcript" });
  const back = () => screen.getByRole("button", { name: "Back to profile" });
  // The shared panel announces a read only after a delay; it is busy at once.
  const reading = () => document.querySelector('[aria-busy="true"]');

  it("moves into Back while loading, keeping the list mounted, and goes back", async () => {
    history(() => new Promise(() => {}));
    actions()[1]?.focus();
    await userEvent.keyboard("{Enter}");
    expect(reading()).not.toBeNull();
    expect(back()).toHaveFocus();
    expect(actions()).toHaveLength(2);
    await userEvent.keyboard("{Enter}");
    expect(reading()).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Back to profile" }),
    ).toBeNull();
  });

  it("reads an open transcript again on Refresh", async () => {
    const transcript = vi.fn(async () => ({ turns: [] }));
    history(transcript);
    await userEvent.click(actions()[0] as HTMLElement);
    await waitFor(() => expect(transcript).toHaveBeenCalledTimes(1));
    await userEvent.click(
      screen.getByRole("button", { name: "Refresh transcript" }),
    );
    await waitFor(() => expect(transcript).toHaveBeenCalledTimes(2));
  });

  it("opens the thread's transcript when it arrives from agent activity, then goes back", async () => {
    const transcript = vi.fn(() => new Promise<never>(() => {}));
    const done = vi.fn();
    history(
      transcript,
      [row("c1"), { ...row("c1/r1"), channelId: "c1", root: "r1" }],
      {
        conversation: { channelId: "c1", rootId: "r1" },
        initialTranscript: { opening: 1, done },
      },
    );
    expect(transcript).toHaveBeenCalledWith("p1", "c1/r1", expect.anything());
    expect(done).toHaveBeenCalled();
    expect(back()).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(screen.queryByRole("status")).toBeNull();
  });
});

it("shows saved arguments changed elsewhere after its own save", async () => {
  const { saves, outside } = mount();
  const args = screen.getByRole("textbox", { name: "Arguments" });
  await userEvent.type(args, "\n--force");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(saves).toHaveLength(1));
  outside({ ...(saves[0] as Config), args: ["acp", "--other"] });
  expect(args).toHaveValue("acp\n--other");
});

it("follows saved arguments reverted elsewhere, without a save of its own", async () => {
  const { outside } = mount();
  const args = screen.getByRole("textbox", { name: "Arguments" });
  outside({ ...start, args: ["acp", "--x"] });
  await userEvent.clear(args);
  await userEvent.type(args, "acp\n--x");
  outside({ ...start, args: ["acp"] });
  expect(args).toHaveValue("acp");
});

it("keeps arguments typed while a save is in flight", async () => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const { saves } = mount(undefined, start, 0, gate);
  const args = screen.getByRole("textbox", { name: "Arguments" });
  await userEvent.type(args, "\n--force");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  await userEvent.type(args, "\n--more");
  release();
  await waitFor(() => expect(saves).toHaveLength(1));
  expect(saves[0]?.args).toEqual(["acp", "--force"]);
  expect(args).toHaveValue("acp\n--force\n--more");
});

it("splits its controls between Identity and Settings, each in one", () => {
  const { SettingsTab } = createTabs({
    check: vi.fn(async () => READY),
    cache: modelCache(localStorage),
    runtime: fakeRuntime(),
  });
  const controls = [
    ["combobox", "Harness"],
    ["textbox", "Command"],
    ["textbox", "Arguments"],
    ["group", "Environment"],
    ["textbox", "Workspace"],
    ["combobox", "Sessions"],
    ["button", "Confirm command"],
    ["button", "Check"],
    ["textbox", "Instructions"],
    ["combobox", "Model"],
    ["button", "Type"],
  ] as const;
  const shown = (section: "identity" | "runtime") => {
    const view = render(
      <SettingsTab
        agent={{ config: start } as Agent<Config>}
        save={async () => undefined}
        settingsSection={section}
        settingsHost={{
          typeControl: () => <button type="button">Type</button>,
        }}
      />,
    );
    const names: string[] = controls
      .filter(([role, name]) => screen.queryByRole(role, { name }))
      .map(([, name]) => name);
    view.unmount();
    return names;
  };
  expect(shown("identity")).toEqual(["Instructions", "Model", "Type"]);
  expect(shown("runtime")).toEqual([
    "Harness",
    "Command",
    "Arguments",
    "Environment",
    "Workspace",
    "Sessions",
    "Confirm command",
    "Check",
  ]);
});

it("saves Identity while the launch it hides is incomplete", async () => {
  const { SettingsTab } = createTabs({
    check: vi.fn(async () => READY),
    cache: modelCache(localStorage),
    runtime: fakeRuntime(),
  });
  const save = vi.fn(async (_: Config) => undefined);
  // A retype to ACP waits on this save, with the default blank command.
  const blank = { ...DEFAULT_CONFIG, command: "" };
  render(
    <SettingsTab
      agent={{ config: blank } as Agent<Config>}
      save={save}
      settingsSection="identity"
      settingsHost={{ pendingSave: async () => undefined }}
    />,
  );
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  await userEvent.type(
    screen.getByRole("textbox", { name: "Instructions" }),
    "Be brief.",
  );
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  expect(save.mock.calls[1]?.[0]).toMatchObject({ instructions: "Be brief." });
});
