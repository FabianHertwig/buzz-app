// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import {
  validateObject,
  type AttentionObject,
  type AttentionValue,
} from "../../features/agents/attention";
import {
  autoFixInterestId,
  createGithubPrAutoFix,
  githubPrWatchId as slug,
} from "../../features/agents/github-pr-auto-fix";
import type {
  Agent,
  AgentChange,
  AgentsSnapshot,
} from "../../features/agents/service";
import type { RelayData } from "../../features/relay/service";
import { AutoFix } from "./AutoFix";
import type { PullChecklist } from "./pull";

afterEach(cleanup);
const url = "https://github.com/example/project/pull/1";
const pubkey = "a".repeat(64);
const chat = "0b0e5f4e-2a6c-4d8e-9f10-1a2b3c4d5e6f";

function harness({
  place = "here",
  authored = true,
  attentionEnabled = true,
  attention = {} as Record<string, AttentionValue>,
} = {}) {
  const channel = {
    id: chat,
    name: "Work",
    channelType: "solo",
    creator: "viewer",
    members: [pubkey],
  };
  const channels = { status: "ready", channels: [channel] };
  const session = {
    viewer: "viewer",
    channels: {
      list: () => channels,
      subscribeList: () => () => {},
      ensureList: () => () => {},
    },
  };
  const connection = { status: "ready", generation: 1, scope: "s", session };
  const relay = {
    snapshot: () => connection,
    subscribe: () => () => {},
  } as unknown as RelayData;
  const objects = (values: Record<string, AttentionValue>) =>
    Object.fromEntries(
      Object.entries(values).map(([slug, value]) => [
        slug,
        { slug, value, modifiedAt: 1 } satisfies AttentionObject,
      ]),
    );
  let agent = {
    key: "agent-key",
    pubkey,
    name: "Builder",
    place,
    attentionEnabled,
    attention: objects(attention),
    skipped: {},
  } as unknown as Agent;
  let snapshot: Pick<AgentsSnapshot, "status" | "agents"> = {
    status: "ready",
    agents: [agent],
  };
  const listeners = new Set<() => void>();
  // The service applies an owner's change to the agent's attention.
  const save = vi.fn(async (_key: string, change: AgentChange) => {
    const next = { ...agent.attention };
    for (const [slug, value] of Object.entries(change.attention ?? {}))
      if (value === null) delete next[slug];
      else next[slug] = { slug, value, modifiedAt: 2 };
    agent = { ...agent, attention: next };
    snapshot = { status: "ready", agents: [agent] };
    for (const listener of listeners) listener();
  });
  const agents = {
    snapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    githubPrAutoFix: createGithubPrAutoFix({
      snapshot: () => snapshot,
      save,
      attentionProviders: () => [{ provider: "attention/github-pr" }],
    }),
  } as unknown as Parameters<typeof AutoFix>[0]["agents"];
  render(
    <AutoFix
      relay={relay}
      agents={agents}
      channelId={chat}
      // As GitHub links may case it; the watch is keyed by the canonical URL.
      url="https://github.com/Example/Project/pull/1"
      label="project#1"
      pull={{ state: "open", authored } as unknown as PullChecklist}
    />,
  );
  return { save };
}

it("turns on the watch github_watch_pr keeps, with an Interest, and off removes both", async () => {
  const { save } = harness();
  const watch = `watch/${await slug(url)}`;
  await userEvent.click(
    await screen.findByRole("switch", { name: "Auto-fix" }),
  );
  const on = save.mock.calls[0]?.[1];
  expect(save.mock.calls[0]?.[0]).toBe("agent-key");
  const value = on?.attention?.[watch];
  expect(value).toMatchObject({
    type: "source",
    enabled: true,
    provider: "attention/github-pr",
    config: { pr: url },
    channel: chat,
  });
  const interest = `interest/${(value as { interest_id: string }).interest_id}`;
  // The agent's attention store accepts both as written.
  for (const [key, object] of Object.entries(on?.attention ?? {}))
    expect(validateObject(key, object)).toBeUndefined();
  expect(on?.attention?.[interest]).toMatchObject({
    type: "interest",
    instructions: expect.stringContaining(url),
  });
  await waitFor(() =>
    expect(screen.getByRole("switch", { name: "Auto-fix" })).toBeChecked(),
  );
  expect(screen.getByText(/Builder is fixing/)).toBeVisible();
  await userEvent.click(screen.getByRole("switch", { name: "Auto-fix" }));
  expect(save.mock.calls[1]?.[1].attention).toEqual({
    [watch]: null,
    [interest]: null,
  });
  await waitFor(() =>
    expect(screen.getByRole("switch", { name: "Auto-fix" })).not.toBeChecked(),
  );
});

it("offers to move the agent's watch for another job into auto-fix, keeping that job's Interest", async () => {
  const id = await slug(url);
  const watch = `watch/${id}`;
  const { save } = harness({
    attention: {
      "interest/my-job": { type: "interest", instructions: "Report on it" },
      [watch]: {
        type: "source",
        interest_id: "my-job",
        enabled: true,
        provider: "attention/github-pr",
        config: { pr: url },
        channel: chat,
      },
    },
  });
  const control = await screen.findByRole("switch", { name: "Auto-fix" });
  expect(control).not.toBeChecked();
  expect(screen.getByText(/already watches this pull request/)).toBeVisible();
  await userEvent.click(control);
  const change = save.mock.calls[0]?.[1].attention ?? {};
  expect(change[watch]).toMatchObject({ interest_id: autoFixInterestId(id) });
  expect(change).not.toHaveProperty("interest/my-job");
  await waitFor(() =>
    expect(screen.getByRole("switch", { name: "Auto-fix" })).toBeChecked(),
  );
});

it("doesn't claim the agent is fixing when Attention is off or the watch's Interest is gone", async () => {
  const id = await slug(url);
  const watch = `watch/${id}`;
  const interest = `interest/${autoFixInterestId(id)}`;
  const value: AttentionValue = {
    type: "source",
    interest_id: autoFixInterestId(id),
    enabled: true,
    provider: "attention/github-pr",
    config: { pr: url },
    channel: chat,
  };
  const { save } = harness({
    attentionEnabled: false,
    attention: {
      [interest]: { type: "interest", instructions: "Fix it" },
      [watch]: value,
    },
  });
  const control = await screen.findByRole("switch", { name: "Auto-fix" });
  expect(control).toBeChecked();
  expect(screen.getByText(/Attention is off/)).toBeVisible();
  expect(screen.queryByText(/is fixing/)).toBeNull();
  await userEvent.click(control);
  expect(save.mock.calls[0]?.[1].attention).toEqual({
    [watch]: null,
    [interest]: null,
  });
  cleanup();
  harness({ attention: { [watch]: value } });
  expect(
    await screen.findByRole("switch", { name: "Auto-fix" }),
  ).not.toBeChecked();
});

it("is offered only for the viewer's pull request with a local agent, and needs Attention on", async () => {
  harness({ place: "hosted" });
  harness({ authored: false });
  await slug(url);
  expect(screen.queryByRole("switch")).toBeNull();
  cleanup();
  harness({ attentionEnabled: false });
  expect(
    await screen.findByRole("switch", { name: "Auto-fix" }),
  ).toHaveAttribute("aria-disabled", "true");
  expect(screen.getByText(/Turn on Attention/)).toBeVisible();
});
