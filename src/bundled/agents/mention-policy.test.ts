import { expect, it, vi } from "vitest";
import type { Agent } from "../../features/agents/types";
import type { RelaySession } from "../../features/relay/session";
import { outgoingMentionPolicy } from "./mention-policy";

function setup() {
  const agent = {
    pubkey: "nova",
    owner: "me",
    sharedChannels: { minimizeMentions: true },
  } as Agent;
  const state = {
    agent,
    members: ["me", "nova", "unnamed"],
    unnamed: new Set(["unnamed"]),
    profiles: new Map<string, { isAgent: boolean }>(),
  };
  const ensure = vi.fn(async (_keys: readonly string[]) => {});
  const session = {
    scope: "community",
    viewer: "me",
    channels: {
      list: () => ({ channels: [{ id: "room", members: state.members }] }),
    },
    agentChoices: { snapshot: () => ({ identities: [state.agent] }) },
    profiles: {
      snapshot: () => state.profiles,
      unnamed: () => state.unnamed,
      ensure,
    },
  } as unknown as RelaySession;
  let current = session;
  const policy = outgoingMentionPolicy(
    { find: () => state.agent },
    () => current,
  );
  const controller = new AbortController();
  const check = (scope = session.scope) =>
    policy.requestTitle({
      channelId: "room",
      viewer: "me",
      scope,
      recipients: ["nova"],
      signal: controller.signal,
    });
  return {
    state,
    ensure,
    check,
    controller,
    switchSession: () => {
      current = { ...session, scope: "other" };
    },
  };
}

it("skips unnamed members and stops looking up profiles at the host deadline", async () => {
  const { state, ensure, check, controller } = setup();
  expect(await check()).toBe(false);
  expect(ensure).not.toHaveBeenCalled();
  const firstBatch = Array.from({ length: 32 }, (_, i) => `member-${i}`);
  state.members.push(
    ...firstBatch,
    "also unnamed",
    "unknown",
    ...firstBatch.map((key) => `${key}-next`),
  );
  ensure.mockImplementationOnce(async () => {
    state.unnamed = new Set([...state.unnamed, "also unnamed"]);
  });
  ensure.mockImplementationOnce(async () => {
    controller.abort();
  });
  expect(await check()).toBe(false);
  expect(ensure).toHaveBeenCalledWith(firstBatch);
  expect(ensure).toHaveBeenCalledTimes(2);
  expect(ensure.mock.calls[1]?.[0]).not.toContain("also unnamed");
});

it.each(["same session", "switched session", "left channel", "opted out"])(
  "counts a newly confirmed person only in the sending channel and session (%s)",
  async (scenario) => {
    const { state, ensure, check, switchSession } = setup();
    state.members.push("peer");
    expect(await check("other")).toBe(false);
    expect(ensure).not.toHaveBeenCalled();
    ensure.mockImplementationOnce(async () => {
      state.profiles = new Map([["peer", { isAgent: false }]]);
      if (scenario === "switched session") switchSession();
      if (scenario === "left channel")
        state.members = state.members.slice(0, -1);
      if (scenario === "opted out")
        state.agent = { ...state.agent, sharedChannels: undefined };
    });
    expect(await check()).toBe(scenario === "same session");
  },
);
