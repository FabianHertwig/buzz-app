// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  Agent,
  Agents,
  AgentsSnapshot,
  RegisteredAgentType,
  SessionUsage,
} from "../../features/agents/service";
import { budgetWarnings, setLimit } from "./budget-preference";
import { DEFAULT_DAYS } from "./stats";
import { ThreadBudget } from "./ThreadBudget";
import { todayStore } from "./today";

beforeEach(() => localStorage.clear());
afterEach(cleanup);

const agent = {
  key: "a".repeat(64),
  pubkey: "a".repeat(64),
  name: "Pixel",
  type: "buzz.claude-code/claude",
  owner: "f".repeat(64),
  relay: "wss://relay.example.com",
  place: "here",
  config: {},
} as unknown as Agent;
const DAY = 86_400_000;
/** One request the harness priced itself, `daysAgo` days back. */
const session = (
  id: string,
  usd: number,
  root: string,
  daysAgo = 0,
): SessionUsage => {
  const at = new Date().setMinutes(0, 0, 0) - daysAgo * DAY;
  return {
    id,
    revision: id,
    gaps: [],
    channelId: "channel-1",
    root,
    startedAt: at,
    lastAt: at,
    observations: [
      {
        at,
        model: "example-unpriced-model",
        tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
        cost: { usd, source: "test" },
      },
    ],
  };
};
function host(sessions: readonly SessionUsage[]): Agents {
  const snapshot = {
    status: "ready",
    agents: [agent],
    running: [agent],
  } as unknown as AgentsSnapshot;
  const types = [
    {
      key: "buzz.claude-code/claude",
      title: "Claude",
      usage: async () => sessions,
    },
  ] as unknown as RegisteredAgentType[];
  return {
    snapshot: () => snapshot,
    types: () => types,
    subscribe: () => () => {},
    conversationReads: () => ({
      ownerReadable: () => true,
      channelLabel: () => undefined,
    }),
  } as unknown as Agents;
}

it("warns in a thread past its budget, counting earlier days, until dismissed", async () => {
  const user = userEvent.setup();
  budgetWarnings.set(true);
  setLimit(10);
  const store = todayStore(
    host([
      session("today", 4, "thread-over"),
      session("earlier", 7, "thread-over", 3),
      session("other", 9, "thread-under"),
    ]),
    Date.now,
    DEFAULT_DAYS,
  );
  const props = {
    store,
    openUsage: vi.fn(),
    scope: "example",
    channelId: "channel-1",
  };
  const { unmount } = render(
    <>
      <ThreadBudget {...props} threadRootId="thread-over" />
      <ThreadBudget {...props} threadRootId="thread-under" />
    </>,
  );
  const notice = await screen.findByRole("status");
  expect(notice.textContent).toContain("$11.00, past your $10.00 budget");
  expect(screen.getAllByRole("status")).toHaveLength(1);

  await user.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(screen.queryByRole("status")).toBeNull();
  unmount();
  render(<ThreadBudget {...props} threadRootId="thread-over" />);
  await store.refresh();
  expect(screen.queryByRole("status")).toBeNull();
});

it("shows nothing while turned off", async () => {
  setLimit(1);
  const store = todayStore(host([session("s", 5, "t")]), Date.now, 30);
  render(
    <ThreadBudget
      store={store}
      openUsage={vi.fn()}
      scope="example"
      channelId="channel-1"
      threadRootId="t"
    />,
  );
  await store.refresh();
  expect(screen.queryByRole("status")).toBeNull();
});
