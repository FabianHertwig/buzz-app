// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import {
  type McpList,
  NOT_OWNERS,
  reportMcpFailures,
} from "../../features/agents/mcp-servers";
import type { ReactNode } from "react";
import type {
  Agent,
  Agents,
  AgentType,
  RegisteredAgentType,
} from "../../features/agents/service";
import { AgentMcpServers } from "./AgentMcpServers";
import { AgentTabs } from "./AgentTabs";

const tauri = vi.hoisted(() => ({
  on: false,
  invoke: vi.fn(async (): Promise<unknown> => null),
}));
vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => tauri.on,
  invoke: tauri.invoke,
}));
afterEach(() => {
  cleanup();
  tauri.on = false;
  tauri.invoke.mockReset();
});

const agent = {
  key: "a",
  pubkey: "ab".repeat(32),
  owner: "cd".repeat(32),
  name: "Agent",
  type: "claude-code",
  relay: "wss://relay",
  place: "here",
  config: {},
} as unknown as Agent;

type Capability = NonNullable<AgentType["mcpServers"]>;
const OFFER =
  "Your Claude Code config changed since this agent started. Restart the agent to apply it.";

function show(
  inherited: Capability["inherited"],
  restartAgent: () => Promise<void> = async () => {},
  extra: Partial<Capability> = {},
) {
  render(
    <AgentMcpServers
      agents={{ setMcp: vi.fn() }}
      agent={agent}
      capability={{
        transports: ["stdio", "http"],
        label: "Claude Code",
        ...(inherited ? { inherited } : {}),
        ...extra,
      }}
      restartAgent={restartAgent}
    />,
  );
}

const servers = [{ name: "github", source: "From your Claude Code config" }];

it("offers a restart when a running process started on another config", async () => {
  show(async () => ({ servers, changed: true }));
  expect(await screen.findByText(OFFER)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Restart agent" })).toBeVisible();
});

it("offers none when the config matches, or nothing runs", async () => {
  show(async () => ({ servers, changed: false }));
  await screen.findByText("github");
  expect(screen.queryByText(OFFER)).toBeNull();
  cleanup();
  show(async () => ({ servers }));
  await screen.findByText("github");
  expect(screen.queryByRole("button", { name: "Restart agent" })).toBeNull();
});

it("clears the offer after a restart, in place, and keeps it when the restart fails", async () => {
  const user = userEvent.setup();
  let running = true;
  const restartAgent = vi
    .fn<() => Promise<void>>()
    .mockRejectedValueOnce(new Error("Couldn't stop it"))
    .mockImplementation(async () => {
      running = false;
    });
  show(async () => ({ servers, changed: running }), restartAgent);
  await user.click(
    await screen.findByRole("button", { name: "Restart agent" }),
  );
  await user.click(screen.getByRole("button", { name: "Restart" }));
  expect(await screen.findByText("Couldn't stop it")).toBeInTheDocument();
  expect(screen.getByText(OFFER)).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Restart agent" }));
  await user.click(screen.getByRole("button", { name: "Restart" }));
  await waitFor(() => expect(screen.queryByText(OFFER)).toBeNull());
  expect(restartAgent).toHaveBeenCalledTimes(2);
});

it("keeps its state when the harness config can't be read", async () => {
  show(() => Promise.reject(new Error("unreadable")));
  await screen.findByText("No MCP servers yet");
  expect(screen.queryByText(OFFER)).toBeNull();
});

it("says how a harness that needs no restart picks up its config", async () => {
  show(async () => ({ servers: [] }), undefined, {
    label: "Codex",
    note: "Codex picks up changes to its own config on its next message.",
  });
  expect(
    await screen.findByText(
      "Codex picks up changes to its own config on its next message.",
    ),
  ).toBeInTheDocument();
});

it("pauses a list someone else wrote, offering Reset but no approve", async () => {
  const user = userEvent.setup();
  const setMcp = vi.fn(async () => {});
  const paused = {
    ...agent,
    config: { mcpPaused: NOT_OWNERS },
  } as unknown as Agent;
  render(
    <AgentMcpServers
      agents={{ setMcp, currentMcp: () => undefined }}
      agent={paused}
      capability={{ transports: ["stdio", "http"], label: "Claude Code" }}
      restartAgent={async () => {}}
    />,
  );
  expect(await screen.findByRole("alert")).toHaveTextContent(NOT_OWNERS);
  expect(screen.getByRole("button", { name: "Add server" })).toBeDisabled();
  expect(screen.queryByRole("button", { name: /approve/i })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Reset MCP servers" }));
  await waitFor(() =>
    expect(setMcp).toHaveBeenCalledWith(agent.key, {
      servers: [],
      enabledInherited: [],
    }),
  );
});

it("shows the normal empty state when someone else's settings carry no list", async () => {
  show(async () => ({ servers: [] }));
  expect(await screen.findByText("No MCP servers yet")).toBeInTheDocument();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole("button", { name: "Add server" })).toBeEnabled();
});

it("splits a whole command line and closes the form when reading values after the save fails", async () => {
  const user = userEvent.setup();
  const setMcp = vi.fn(async () => {});
  tauri.on = true;
  tauri.invoke.mockRejectedValue(
    new Error("Keychain access was denied. Allow access and retry"),
  );
  render(
    <AgentMcpServers
      agents={{ setMcp, currentMcp: () => undefined }}
      agent={agent}
      capability={{ transports: ["stdio", "http"], label: "Claude Code" }}
      restartAgent={async () => {}}
    />,
  );
  await user.click(await screen.findByRole("button", { name: "Add server" }));
  await user.type(screen.getByLabelText("Server name"), "jambot");
  await user.type(
    screen.getByLabelText("Command"),
    "uv run '/My Tools/.venv/bin/jambot'",
  );
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(setMcp).toHaveBeenCalledWith(agent.key, {
      servers: [
        expect.objectContaining({
          name: "jambot",
          command: "uv",
          args: ["run", "/My Tools/.venv/bin/jambot"],
        }),
      ],
      enabledInherited: [],
    }),
  );
  await waitFor(() =>
    expect(screen.queryByLabelText("Server name")).toBeNull(),
  );
});

it("says why one of the agent's servers failed to start", async () => {
  const list: McpList = {
    servers: [
      {
        name: "docs",
        enabled: true,
        slot: "00000000000000aa",
        transport: "http",
        url: "https://example.com/mcp",
        headers: [],
      },
    ],
    enabledInherited: [],
  };
  render(
    <AgentMcpServers
      agents={{ setMcp: vi.fn() }}
      agent={{ ...agent, config: { mcpServers: list } } as unknown as Agent}
      capability={{ transports: ["stdio", "http"], label: "Claude Code" }}
      restartAgent={async () => {}}
    />,
  );
  expect(await screen.findByText("docs")).toBeInTheDocument();
  expect(screen.queryByText(/Failed to start/)).toBeNull();
  act(() => {
    reportMcpFailures(agent.pubkey, list, { docs: "ECONNREFUSED" });
  });
  expect(screen.getByText("Failed to start: ECONNREFUSED")).toBeInTheDocument();
});

it("leaves a harness's own server off until it's turned on", async () => {
  const user = userEvent.setup();
  const setMcp = vi.fn(async () => {});
  render(
    <AgentMcpServers
      agents={{ setMcp, currentMcp: () => undefined }}
      agent={agent}
      capability={{
        transports: ["stdio", "http"],
        label: "Claude Code",
        inherited: async () => ({ servers }),
      }}
      restartAgent={async () => {}}
    />,
  );
  const use = await screen.findByRole("switch", { name: "Use github" });
  expect(use).not.toBeChecked();
  await user.click(use);
  await waitFor(() =>
    expect(setMcp).toHaveBeenCalledWith(agent.key, {
      servers: [],
      enabledInherited: ["github"],
    }),
  );
});

it("keeps the name of a harness server that's turned off in its config, without a switch for it", async () => {
  const user = userEvent.setup();
  const setMcp = vi.fn(async () => {});
  render(
    <AgentMcpServers
      agents={{ setMcp, currentMcp: () => undefined }}
      agent={agent}
      capability={{
        transports: ["stdio", "http"],
        label: "Codex",
        inherited: async () => ({ servers: [], taken: ["off-tools"] }),
      }}
      restartAgent={async () => {}}
    />,
  );
  await user.click(await screen.findByRole("button", { name: "Add server" }));
  expect(screen.queryByRole("switch", { name: "Use off-tools" })).toBeNull();
  await user.type(screen.getByLabelText("Server name"), "OFF-Tools");
  await user.type(screen.getByLabelText("Command"), "agent-tool");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(
    await screen.findByText("A server already has this name. Choose another."),
  ).toBeInTheDocument();
  expect(setMcp).not.toHaveBeenCalled();
});

function showInSettings(
  settingsContent: ReactNode,
  type?: RegisteredAgentType,
) {
  const agents = {
    subscribe: () => () => {},
    classifier: () => "unavailable",
    memberships: () => [],
    configHistory: () => undefined,
    memoryEditable: () => false,
    addedTabs: () => [],
    registerTab: () => {},
    controlAttention: () => {},
  } as unknown as Agents;
  render(
    <AgentTabs
      agents={agents}
      agent={agent}
      type={type}
      channels={[]}
      settingsHost={{}}
      memories={undefined}
      showSettings
      settingsContent={settingsContent}
    />,
  );
}

it("saves an MCP server from the host's Settings rows without submitting the harness form", async () => {
  const save = vi.fn();
  const setMcp = vi.fn(async () => {});
  const type = {
    tabs: [
      {
        id: "settings",
        title: "Settings",
        role: "settings",
        splitSettings: true,
        // Like a plugin built when the host passed its rows in: it renders
        // them inside its own form.
        component: ({ settingsContent }: { settingsContent?: ReactNode }) => (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              save();
            }}
          >
            {settingsContent}
            <button type="submit">Save settings</button>
          </form>
        ),
      },
    ],
  } as unknown as RegisteredAgentType;
  showInSettings(
    <AgentMcpServers
      agents={{ setMcp }}
      agent={agent}
      capability={{ transports: ["stdio"], label: "goose" }}
      restartAgent={async () => {}}
    />,
    type,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Add server" }));
  await user.type(screen.getByLabelText("Server name"), "jambot");
  await user.type(screen.getByLabelText("Command"), "/bin/jambot");
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(setMcp).toHaveBeenCalledOnce());
  expect(save).not.toHaveBeenCalled();
});

it("guards tab switches only when the saved MCP server has unsaved edits", async () => {
  const user = userEvent.setup();
  const server = {
    name: "reports",
    enabled: true,
    slot: "00000000000000a1",
    transport: "http",
    url: "https://example.org/mcp",
    headers: ["Authorization"],
  };
  showInSettings(
    <AgentMcpServers
      agents={{}}
      agent={{
        ...agent,
        config: { mcpServers: { servers: [server], enabledInherited: [] } },
      }}
      capability={{ transports: ["http"], label: "goose" }}
      restartAgent={async () => {}}
    />,
  );

  const settings = screen.getByRole("tab", { name: "Settings" });
  const memory = screen.getByRole("tab", { name: "Memory" });
  const editServer = async () => {
    await user.click(screen.getByRole("button", { name: "reports actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Edit" }));
  };

  await editServer();
  await user.click(memory);
  expect(memory).toHaveAttribute("aria-selected", "true");
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();

  await user.click(settings);
  await editServer();
  const value = screen.getByLabelText("Value of Authorization");
  await user.type(value, "replacement");
  await user.click(memory);
  expect(await screen.findByRole("alertdialog")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Keep editing" }));
  await user.clear(value);
  await user.click(memory);
  expect(memory).toHaveAttribute("aria-selected", "true");

  await user.click(settings);
  await editServer();
  await user.type(screen.getByLabelText("URL"), "/changed");
  await user.click(memory);
  expect(await screen.findByRole("alertdialog")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Discard changes" }));
  expect(memory).toHaveAttribute("aria-selected", "true");
  await user.click(settings);
  await editServer();
  expect(screen.getByLabelText("URL")).toHaveValue(server.url);
});

const stdio = {
  name: "srv",
  enabled: true,
  slot: "00000000000000a1",
  transport: "stdio",
  command: "srv",
  args: ["--prefix", "", "two\nlines"],
  env: ["A"],
};

it("keeps a stdio server's args as saved when only its env names change", async () => {
  const user = userEvent.setup();
  const setMcp = vi.fn(async () => {});
  render(
    <AgentMcpServers
      agents={{ setMcp, currentMcp: () => undefined }}
      agent={
        {
          ...agent,
          config: { mcpServers: { servers: [stdio], enabledInherited: [] } },
        } as unknown as Agent
      }
      capability={{ transports: ["stdio"], label: "Claude Code" }}
      restartAgent={async () => {}}
    />,
  );
  await user.click(await screen.findByRole("button", { name: "srv actions" }));
  await user.click(await screen.findByRole("menuitem", { name: "Edit" }));
  await user.type(
    screen.getByLabelText("Environment variable names, one per line"),
    "\nB",
  );
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(setMcp).toHaveBeenCalledWith(agent.key, {
      servers: [expect.objectContaining({ args: stdio.args, env: ["A", "B"] })],
      enabledInherited: [],
    }),
  );
});

it("shows one value field for a name listed twice, and locks Transport while saving", async () => {
  const user = userEvent.setup();
  let finish!: () => void;
  const setMcp = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  render(
    <AgentMcpServers
      agents={{ setMcp, currentMcp: () => undefined }}
      agent={agent}
      capability={{ transports: ["stdio", "http"], label: "Claude Code" }}
      restartAgent={async () => {}}
    />,
  );
  await user.click(await screen.findByRole("button", { name: "Add server" }));
  await user.type(screen.getByLabelText("Server name"), "jambot");
  const keys = screen.getByLabelText(
    "Environment variable names, one per line",
  );
  await user.type(keys, "DUP\nDUP");
  expect(screen.getAllByLabelText("Value of DUP")).toHaveLength(1);
  expect(screen.getByText("A name is listed twice")).toBeInTheDocument();
  await user.clear(keys);
  await user.type(screen.getByLabelText("Command"), "jambot");
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(setMcp).toHaveBeenCalled());
  expect(screen.getByRole("combobox", { name: "Transport" })).toBeDisabled();
  await act(async () => finish());
});

it("keeps the latest read of the harness config, not a slower older one", async () => {
  let stale!: (found: { servers: typeof servers; changed: boolean }) => void;
  const inherited = vi
    .fn<NonNullable<Capability["inherited"]>>()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          stale = resolve;
        }),
    )
    .mockResolvedValue({
      servers: [{ name: "fresh", source: "From your Claude Code config" }],
    });
  const props = {
    agents: { setMcp: vi.fn() },
    capability: {
      transports: ["stdio"] as const,
      label: "Claude Code",
      inherited,
    },
    restartAgent: async () => {},
  };
  const { rerender } = render(<AgentMcpServers {...props} agent={agent} />);
  rerender(<AgentMcpServers {...props} agent={{ ...agent } as Agent} />);
  await screen.findByText("fresh");
  await act(async () => stale({ servers, changed: true }));
  expect(screen.getByText("fresh")).toBeInTheDocument();
  expect(screen.queryByText("github")).toBeNull();
  expect(screen.queryByText(OFFER)).toBeNull();
});

it("drops the harness's servers when its capability no longer reads them", async () => {
  const props = {
    agents: { setMcp: vi.fn() },
    agent,
    restartAgent: async () => {},
  };
  const { rerender } = render(
    <AgentMcpServers
      {...props}
      capability={{
        transports: ["stdio"],
        label: "Claude Code",
        inherited: async () => ({ servers, changed: true }),
      }}
    />,
  );
  await screen.findByText(OFFER);
  rerender(
    <AgentMcpServers
      {...props}
      capability={{ transports: ["stdio"], label: "Claude Code" }}
    />,
  );
  await waitFor(() => expect(screen.queryByText("github")).toBeNull());
  expect(screen.queryByText(OFFER)).toBeNull();
});
