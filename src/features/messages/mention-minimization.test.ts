import { expect, it, vi } from "vitest";
import { bundledContribution } from "../../plugins/provenance";
import { mentionPolicy } from "../agents/mention-policy";
import type { Agents } from "../agents/types";
import type { ComposerSession } from "./composer-session";
import { minimizeMention } from "./mention-minimization";

it("skips unnamed members and sends in full when a profile read stalls", async () => {
  const agent = {
    pubkey: "nova",
    owner: "me",
    sharedChannels: { minimizeMentions: true },
  };
  const agents = { find: () => agent } as unknown as Agents;
  const policy = mentionPolicy(agents);
  const entry = {
    ...policy,
    key: `buzz.agents/${policy.id}`,
    pluginId: "buzz.agents",
    revision: "1",
  };
  bundledContribution(entry);
  const members = ["me", "nova", "unnamed"];
  const unnamed = new Set(["unnamed"]);
  let rejectRead!: (error: Error) => void;
  const ensure = vi.fn(
    () =>
      new Promise<void>((_, reject) => {
        rejectRead = reject;
      }),
  );
  const session = {
    viewer: "me",
    channels: {
      list: () => ({
        channels: [{ id: "room", channelType: "stream", members }],
      }),
    },
    agentChoices: { snapshot: () => ({ identities: [agent] }) },
    profiles: {
      snapshot: () => new Map(),
      unnamed: () => unnamed,
      ensure,
    },
  } as unknown as ComposerSession;
  const check = () =>
    minimizeMention(
      session,
      "room",
      ["nova"],
      agents,
      { snapshot: () => [entry], subscribe: () => () => {} },
      new AbortController().signal,
    );
  expect(check()).toBe(false);
  expect(ensure).not.toHaveBeenCalled();
  const firstBatch = Array.from({ length: 32 }, (_, i) => `member-${i}`);
  members.push(...firstBatch, "also unnamed", "unknown");
  vi.useFakeTimers();
  try {
    ensure.mockImplementationOnce(
      () => new Promise<void>((resolve) => setTimeout(resolve, 1000)),
    );
    const sent = vi.fn();
    const result = Promise.resolve(check()).then(sent);
    expect(ensure).toHaveBeenCalledWith(firstBatch);
    unnamed.add("also unnamed");
    await vi.advanceTimersByTimeAsync(1000);
    expect(ensure).toHaveBeenLastCalledWith(["unknown"]);
    expect(sent).not.toHaveBeenCalled();
    // The second batch shares the first one's deadline.
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent).toHaveBeenCalledWith(false);
    rejectRead(new Error("Offline"));
    await result;
  } finally {
    vi.useRealTimers();
  }
});
