import { createTestSession } from "../test-helpers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Host, HostResponse } from "../../../features/host/service";
import type { RelayData } from "../../../features/relay/service";
import { createAgentClient } from "../agents/client";
import * as stable from "../../../../tests/fixtures/stable-v1.0.14-registration/registration";
import { sessionTarget, type BuilderlabSession } from "../session";
import { builderlabType } from "./index";

/** Beta (this build) and Stable v1.0.14 share one browser storage. Stable's own
 * registration.ts, byte for byte, replays and completes what Beta saved; the
 * provider answers a replayed key with the agent it already made, as provider
 * (d) does for a first agent's key. */
const relay = {
  snapshot: () => ({ status: "disconnected", generation: 0 }),
  subscribe: () => () => {},
} as unknown as RelayData;
const subject = "account-a";
const pubkey = "ab".repeat(32);
const config = {
  instructions: "",
  modelId: "one",
  reasoningEffort: "high",
  subject,
};
const provision = {
  name: "Helper",
  community: "wss://agent.example",
  config,
  signal: new AbortController().signal,
};
const response = (value: unknown, status = 200): HostResponse => ({
  status,
  headers: {},
  body: JSON.stringify(value),
});
let storage = new Map<string, string>();
const registered = new Map<string, string>();
const sent: { key: string; first: boolean }[] = [];
let lose = false;

beforeEach(() => {
  vi.stubEnv("VITE_BUZZ_BUILDERLAB_URL", "https://builderlab.example");
  storage = new Map();
  registered.clear();
  sent.length = 0;
  lose = false;
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
    get length() {
      return storage.size;
    },
    key: (index: number) => [...storage.keys()][index] ?? null,
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** A running Beta: a fresh adapter on the saved storage, as after a restart. */
async function beta() {
  const session: BuilderlabSession = createTestSession(
    async () => ({
      revision: "credential",
      account: {
        subject,
        email: "a@example.com",
        canUseRemoteAgents: true,
        canUseBuilderlabDecisions: false,
        canUseHostedTranscription: false,
      },
    }),
    undefined,
    { request: (input) => host.request(input) },
  );
  await session.signIn();
  const host: Host = {
    runCommand: vi.fn(),
    request: async (input) => {
      if (input.url.endsWith("/get-model-catalog"))
        return response({
          models: [
            {
              id: "one",
              display_name: "One",
              supported_reasoning_efforts: ["high"],
            },
          ],
        });
      const body = JSON.parse(input.body ?? "{}");
      sent.push({ key: body.idempotency_key, first: !!body.first_agent });
      registered.set(body.idempotency_key, pubkey);
      if (lose) throw new Error("offline");
      return response({
        status: 1,
        agent_id: "provider-id",
        agent_pubkey: pubkey,
      });
    },
  };
  const type = builderlabType(createAgentClient(session), session, relay);
  if (!type.remote) throw new Error("Missing hosted adapter");
  return { remote: type.remote, target: sessionTarget(session), session };
}

/** Stable replays the name's saved request and records its setup as it does. */
function stableReplays(target: string) {
  const intent = stable.registrationIntent(target, subject, "Helper");
  expect(registered.has(intent.key)).toBe(true);
  storage.set(
    `buzz.builderlab.adapter-identity.v1:${pubkey}`,
    JSON.stringify({
      target,
      subject,
      id: "provider-id",
      registration: intent,
    }),
  );
  return intent;
}

function stableCompletes() {
  const identity = JSON.parse(
    storage.get(`buzz.builderlab.adapter-identity.v1:${pubkey}`) ?? "{}",
  );
  stable.clearRegistration(identity.registration);
}

const firstAgentRecords = () =>
  [...storage.keys()].filter((key) => key.includes("first-agent"));

it.each([0, 1, 2, 3, 4] as const)(
  "rolls back to Stable and forward again without a duplicate agent or a replay of the retired request (restart after step %i)",
  async (restartAfter) => {
    let current = await beta();
    const next = async (step: number) => {
      if (step === restartAfter) {
        current.session.dispose();
        current = await beta();
      }
    };
    lose = true;
    await expect(
      current.remote.provision({ ...provision, firstAgent: true }),
    ).rejects.toThrow("Retry the same name");
    lose = false;
    const original = sent[0]?.key as string;
    await next(1);

    const replayed = stableReplays(current.target);
    expect(replayed.key).toBe(original);
    await next(2);

    expect(registered.get(replayed.key)).toBe(pubkey);
    await next(3);

    stableCompletes();
    await next(4);

    const before = sent.length;
    await current.remote.provision(provision);
    expect(sent.length).toBe(before + 1);
    expect(sent.at(-1)).toEqual({ key: expect.any(String), first: false });
    expect(sent.at(-1)?.key).not.toBe(original);
    expect(firstAgentRecords()).toEqual([]);
  },
);

it.each([0, 1, 2, 3] as const)(
  "retires a setup Beta saved when Stable completes it, so nothing replays afterwards (restart after step %i)",
  async (restartAfter) => {
    let current = await beta();
    const next = async (step: number) => {
      if (step === restartAfter) {
        current.session.dispose();
        current = await beta();
      }
    };
    await current.remote.provision({ ...provision, firstAgent: true });
    const original = sent[0]?.key as string;
    await next(1);

    const identity = JSON.parse(
      storage.get(`buzz.builderlab.adapter-identity.v1:${pubkey}`) ?? "{}",
    );
    expect(identity.registration.key).toBe(original);
    await next(2);

    stableCompletes();
    await next(3);

    const before = sent.length;
    await current.remote.provision(provision);
    expect(sent.length).toBe(before + 1);
    expect(sent.at(-1)?.key).not.toBe(original);
    expect(firstAgentRecords()).toEqual([]);
  },
);

it("leaves a different request's record alone when Stable completes", async () => {
  const h = await beta();
  lose = true;
  await expect(
    h.remote.provision({ ...provision, firstAgent: true }),
  ).rejects.toThrow("Retry the same name");
  lose = false;
  stableReplays(h.target);
  const newer = "6f1c2a4e-1b2d-4c3e-8f40-0123456789ab";
  const slot = [...storage.keys()].find((key) => !key.includes("first-agent"));
  storage.set(
    slot ?? "",
    JSON.stringify({ key: newer, createdAt: Date.now() }),
  );
  stableCompletes();
  expect(JSON.parse(storage.get(slot ?? "") ?? "{}").key).toBe(newer);
});

describe("after Stable recovered a lost first agent's request as an ordinary one", () => {
  const reregister = (h: Awaited<ReturnType<typeof beta>>) =>
    h.remote.reregister?.({
      pubkey,
      name: provision.name,
      community: provision.community,
      signal: provision.signal,
    });
  const recoveredByStable = async () => {
    const before = await beta();
    lose = true;
    await expect(
      before.remote.provision({ ...provision, firstAgent: true }),
    ).rejects.toThrow("Retry the same name");
    lose = false;
    const original = sent[0]?.key as string;
    stableReplays(before.target);
    before.session.dispose();
    const after = await beta();
    sent.length = 0;
    return { after, original };
  };

  it("replays the original request as the first agent's, restoring its provenance", async () => {
    const { after, original } = await recoveredByStable();
    expect(await reregister(after)).toEqual({ pubkey, firstAgent: true });
    expect(sent).toEqual([{ key: original, first: true }]);
  });

  it("restores its provenance without registering once the request is too old to replay", async () => {
    const { after } = await recoveredByStable();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 7 * 86_400_000);
    expect(await reregister(after)).toEqual({ pubkey, firstAgent: true });
    expect(sent).toEqual([]);
  });

  it("keeps its provenance when Stable cleared the replay slot as its activation started but setup did not finish", async () => {
    const { after } = await recoveredByStable();
    stableCompletes();
    expect(await reregister(after)).toEqual({ pubkey, firstAgent: true });
    // With Stable's copy gone its age is unknown, so the agent it made is
    // attested rather than its key replayed.
    expect(sent).toEqual([]);
  });

  it("keeps the provenance it restored past the replay window through activation, for a later upgrade to restore again", async () => {
    const { after } = await recoveredByStable();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 7 * 86_400_000);
    expect(await reregister(after)).toEqual({ pubkey, firstAgent: true });
    await after.remote.activate({
      ...provision,
      pubkey,
      auth: ["auth", "cd".repeat(32), "", "ef".repeat(64)],
    });
    // Configuration failed and Stable rewrote the unfinished setup without
    // its first-agent flag, so the next upgrade asks again.
    expect(await reregister(after)).toEqual({ pubkey, firstAgent: true });
    expect(sent.filter(({ first }) => first)).toEqual([]);
  });

  it("leaves an ordinary agent of the same name ordinary", async () => {
    const h = await beta();
    await h.remote.provision(provision);
    sent.length = 0;
    expect(await reregister(h)).toEqual({ pubkey });
    expect(sent).toEqual([]);
  });
});
