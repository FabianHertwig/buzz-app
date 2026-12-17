import { expect, it } from "vitest";
import type { AttentionValue } from "./attention";
import type { Agent, RegisteredAgentType } from "./service";
import { snapshotUpdate } from "./snapshot-update";

const interest = (instructions: string): AttentionValue => ({
  type: "interest",
  instructions,
});
const timer = (interest_id: string, prompt: string): AttentionValue => ({
  type: "timer",
  interest_id,
  prompt,
  enabled: true,
  interval_secs: 3600,
  armed_at: 1,
  max_occurrences: null,
  expires_at: null,
});
const scout = {
  key: "test/scout",
  title: "Scout",
  exportShared: () => ({ runtime: "scout", model: "scout-1" }),
  carry: (config: { instructions: string }) => ({
    instructions: config.instructions,
  }),
  adopt: (carry: { instructions?: string }, config: object) => ({
    ...config,
    instructions: carry.instructions,
  }),
} as unknown as RegisteredAgentType;
const mine = (attention: Record<string, AttentionValue>): Agent => ({
  key: "a".repeat(64),
  pubkey: "a".repeat(64),
  name: "Scout",
  type: "test/scout",
  owner: "f".repeat(64),
  relay: "wss://relay.example",
  place: "here",
  config: { instructions: "Scout ahead." },
  attention: Object.fromEntries(
    Object.entries(attention).map(([slug, value]) => [
      slug,
      { slug, value, modifiedAt: 1 },
    ]),
  ),
  skipped: {},
  timers: {},
  attentionEnabled: true,
});
const file = { name: "Scout", runtime: "scout", model: "scout-1" };

it("makes the agent's attention the file's, removing what only the agent has", () => {
  const agent = mine({
    "interest/sweep": interest("Sweep."),
    "interest/old": interest("Old."),
    "watch/old": timer("old", "Old run."),
  });
  const plan = snapshotUpdate(
    agent,
    scout,
    {
      ...file,
      instructions: "Scout ahead.",
      attention: {
        "interest/sweep": interest("Sweep the floor."),
        "interest/new": interest("New."),
      },
    },
    "Scout ahead.",
  );
  expect(plan.attention).toEqual({
    added: ["interest/new"],
    changed: ["interest/sweep"],
    removed: ["interest/old", "watch/old"],
  });
  expect(plan.change).toEqual({
    attention: {
      "interest/sweep": interest("Sweep the floor."),
      "interest/new": interest("New."),
      "interest/old": null,
      "watch/old": null,
    },
    attentionExpected: agent.attention,
  });
});

it("leaves the agent's attention alone for a file without it, and refuses to replace attention that hasn't loaded", () => {
  const agent = mine({ "interest/sweep": interest("Sweep.") });
  const plan = snapshotUpdate(
    agent,
    scout,
    { ...file, instructions: "Scout on." },
    "Scout on.",
  );
  expect(plan.attention).toBeUndefined();
  expect(plan.change).toEqual({ config: { instructions: "Scout on." } });
  expect(() =>
    snapshotUpdate(
      { ...agent, attentionPending: true },
      scout,
      { ...file, instructions: "Scout on.", attention: {} },
      "Scout on.",
    ),
  ).toThrow("Scout's attention hasn't loaded yet");
});
