// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type {
  Agent,
  Agents,
  AgentsSnapshot,
  RegisteredAgentType,
  SessionUsage,
} from "../../features/agents/service";
import { todayStore } from "./today";
import { SHOWN_AGENTS, TodaySpend } from "./TodaySpend";

afterEach(cleanup);

const agent = (name: string): Agent =>
  ({
    key: name.padEnd(64, "0"),
    pubkey: name.padEnd(64, "0"),
    name,
    type: "buzz.claude-code/claude",
    owner: "f".repeat(64),
    relay: "wss://relay.example.com",
    place: "here",
    config: {},
  }) as unknown as Agent;
/** One request today that the harness priced itself, or left unpriced. */
const session = (id: string, usd?: number): SessionUsage => {
  const at = new Date().setMinutes(0, 0, 0);
  return {
    id,
    revision: id,
    gaps: [],
    startedAt: at,
    lastAt: at,
    observations: [
      {
        at,
        model: "example-unpriced-model",
        tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
        ...(usd !== undefined ? { cost: { usd, source: "test" } } : {}),
      },
    ],
  };
};
function host(
  agents: Agent[],
  usage: (agent: Agent) => readonly SessionUsage[],
): Agents {
  const snapshot = {
    status: "ready",
    agents,
    running: agents,
  } as unknown as AgentsSnapshot;
  const types = [
    {
      key: "buzz.claude-code/claude",
      title: "Claude",
      usage: async (agent: Agent) => usage(agent),
    },
  ] as unknown as RegisteredAgentType[];
  return {
    snapshot: () => snapshot,
    types: () => types,
    subscribe: () => () => {},
  } as unknown as Agents;
}

it("shows today's total, and each agent's share when opened", async () => {
  const user = userEvent.setup();
  const openUsage = vi.fn();
  const spend = new Map([
    ["Pixel", 2.9],
    ["Fizz", 1.38],
  ]);
  const store = todayStore(
    host([agent("Pixel"), agent("Fizz")], (agent) => [
      session(agent.name, spend.get(agent.name)),
    ]),
  );
  render(<TodaySpend store={store} openUsage={openUsage} />);
  await user.click(
    await screen.findByRole("button", {
      name: "Estimated agent spend today: $4.28",
    }),
  );
  const items = within(
    await screen.findByRole("list", { name: "By agent" }),
  ).getAllByRole("listitem");
  const rows = items.map((row) => row.getAttribute("aria-label"));
  expect(rows).toEqual(["Pixel, $2.90", "Fizz, $1.38"]);
  await user.click(screen.getByRole("button", { name: "Open Usage" }));
  expect(openUsage).toHaveBeenCalledOnce();
});

it("marks a total that some unknown cost leaves out, and an unknown agent", async () => {
  const user = userEvent.setup();
  const store = todayStore(
    host([agent("Pixel"), agent("Fizz")], (agent) => [
      session(agent.name, agent.name === "Pixel" ? 1 : undefined),
    ]),
  );
  render(<TodaySpend store={store} openUsage={vi.fn()} />);
  await user.click(
    await screen.findByRole("button", {
      name: "Estimated agent spend today: about $1.00",
    }),
  );
  expect(screen.getByRole("listitem", { name: "Fizz, unknown" })).toBeTruthy();
});

it("lists the costliest agents, and points to Usage for the rest", async () => {
  const user = userEvent.setup();
  const names = Array.from(
    { length: SHOWN_AGENTS + 2 },
    (_, index) => `Agent ${index + 1}`,
  );
  const store = todayStore(
    host(names.map(agent), (agent) => [
      session(agent.name, 10 - names.indexOf(agent.name)),
    ]),
  );
  render(<TodaySpend store={store} openUsage={vi.fn()} />);
  await user.click(
    await screen.findByRole("button", { name: /Estimated agent spend/ }),
  );
  expect(screen.getAllByRole("listitem")).toHaveLength(SHOWN_AGENTS + 1);
  expect(screen.getByText("2 more")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Open Usage" })).toBeTruthy();
});

it("shows nothing without an agent on this computer", async () => {
  const usage = vi.fn(() => [session("s", 1)]);
  const store = todayStore(host([], usage));
  const { container } = render(
    <TodaySpend store={store} openUsage={vi.fn()} />,
  );
  await store.refresh();
  expect(container.textContent).toBe("");
});

it("shows this thread's share above today's total", async () => {
  const inThread = (id: string, usd: number, root?: string) => ({
    ...session(id, usd),
    channelId: "channel-1",
    ...(root ? { root } : {}),
  });
  const reads = {
    ownerReadable: () => true,
    channelLabel: () => undefined,
  };
  const agents = {
    ...host([agent("Pixel")], () => [
      inThread("a", 1.25, "thread-1"),
      inThread("b", 2, "thread-2"),
      inThread("c", 0.5),
    ]),
    conversationReads: () => reads,
  } as unknown as Agents;
  const store = todayStore(agents);
  render(
    <TodaySpend
      store={store}
      openUsage={vi.fn()}
      channelId="channel-1"
      threadRootId="thread-1"
    />,
  );
  expect(
    await screen.findByRole("button", {
      name: "Estimated agent spend today: this thread $1.25, all $3.75",
    }),
  ).toBeTruthy();
});

it("shows today's total alone where agents spent nothing today", async () => {
  const store = todayStore(host([agent("Pixel")], () => [session("a", 2)]));
  render(
    <TodaySpend store={store} openUsage={vi.fn()} channelId="channel-9" />,
  );
  expect(
    await screen.findByRole("button", {
      name: "Estimated agent spend today: $2.00",
    }),
  ).toBeTruthy();
});
