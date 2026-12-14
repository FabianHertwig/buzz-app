import { createTestSession } from "../test-helpers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Host, HostResponse } from "../../../features/host/service";
import type { RelayData } from "../../../features/relay/service";
import { createAgentClient } from "../agents/client";
import * as stable from "../../../../tests/fixtures/stable-v1.0.14-registration/registration";
import { sessionTarget, type BuilderlabSession } from "../session";
import { builderlabType } from "./index";

/** Beta (this build) and Stable v1.0.14 share one browser storage. Stable's own
 * registration.ts, byte for byte, replays and completes what Beta saved. The
 * provider below answers a replayed key with the agent it already made. A
 * provider does that for a first agent's key sent without the first-agent
 * fields only once it replays such keys; one that doesn't yet, modelled by
 * `registry` at the end, conflicts. */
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
  vi.restoreAllMocks();
});

/** A running Beta: a fresh adapter on the saved storage, as after a restart.
 * `answer` stands in for the provider's register-agent, when given. */
async function beta(
  answer?: (body: Record<string, unknown>) => Record<string, unknown>,
) {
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
      if (answer && input.url.endsWith("/register-agent")) {
        sent.push({ key: body.idempotency_key, first: !!body.first_agent });
        const answered = answer(body);
        if (lose) throw new Error("offline");
        return response(answered);
      }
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

/** A provider's agent registration for one owner: one that conflicts on a
 * replayed first agent's key sent without the first-agent fields (`replayFix`
 * false), or one that answers it with the agent it already made. While
 * `contested`, another device holds the first-agent reservation with `winner`. */
function registry(replayFix: boolean, contested = true) {
  const rows = new Map<
    string,
    { pubkey: string; name: string; first?: string; adopted?: true }
  >();
  const made: string[] = [];
  const winner = "cd".repeat(32);
  const answer = (body: Record<string, unknown>) => {
    const key = String(body.idempotency_key);
    const name = String(body.agent_name);
    const first = body.first_agent ? String(body.community_url) : undefined;
    const row = rows.get(key);
    if (row) {
      const same = row.name === name && row.first === first;
      const stableRetry =
        replayFix && !first && row.first !== undefined && row.name === name;
      if (!same && !stableRetry) return { status: 5 };
      return row.adopted
        ? { status: 7, agent_pubkey: row.pubkey }
        : { status: 1, agent_id: `id-${row.pubkey}`, agent_pubkey: row.pubkey };
    }
    if (first && contested) {
      if (replayFix)
        rows.set(key, { pubkey: winner, name, first, adopted: true });
      return { status: 7, agent_pubkey: winner };
    }
    const agent = (made.length + 1).toString(16).padStart(2, "0").repeat(32);
    made.push(agent);
    rows.set(key, { pubkey: agent, name, ...(first ? { first } : {}) });
    return { status: 1, agent_id: `id-${agent}`, agent_pubkey: agent };
  };
  return { answer, made, winner };
}

/** Stable v1.0.14's register-agent handling (client.ts L703-765 at
 * v1.0.14): HTTP 200 with status 2-5 clears the saved request, and any other
 * status but 1 throws, keeping it to retry with the same key. */
function stableCreate(
  target: string,
  name: string,
  answer: (body: Record<string, unknown>) => Record<string, unknown>,
) {
  const intent = stable.registrationIntent(target, subject, name);
  const result = answer({ agent_name: name, idempotency_key: intent.key });
  if ([2, 3, 4, 5].includes(Number(result.status))) {
    stable.clearRegistration(intent);
    throw new Error(`rejected ${result.status}`);
  }
  if (result.status !== 1)
    throw new Error(
      "Creation was not confirmed. Retry the same name to recover the original request.",
    );
  return String(result.agent_pubkey);
}

describe("Stable creating the name while another device's winner waits to be adopted", () => {
  const slot = (target: string, account = subject) =>
    `buzz.builderlab.registration.v1:${JSON.stringify([target, account, "Helper"])}`;
  const RETRY_WINDOW = 7 * 24 * 60 * 60 * 1000 - 5 * 60 * 1000;

  async function adoptionPending(replayFix: boolean) {
    const provider = registry(replayFix);
    const h = await beta(provider.answer);
    await expect(
      h.remote.provision({ ...provision, firstAgent: true }),
    ).rejects.toMatchObject({
      name: "AdoptExistingAgent",
      pubkey: provider.winner,
    });
    const original = sent[0]?.key as string;
    return { h, provider, original, kept: storage.get(slot(h.target)) };
  }

  it("keeps the original request where Stable reads it, and the registry's USE_EXISTING holds it across retries", async () => {
    const { h, provider, original, kept } = await adoptionPending(true);
    expect(JSON.parse(kept ?? "{}")).toMatchObject({
      key: original,
      adopting: provision.community,
    });

    for (const _retry of [1, 2])
      expect(() => stableCreate(h.target, "Helper", provider.answer)).toThrow(
        "Creation was not confirmed",
      );

    expect(provider.made).toEqual([]);
    expect(storage.get(slot(h.target))).toBe(kept);
  });

  it("before the registry's replay change, Stable's first retry of the same key registers a second agent", async () => {
    const { h, provider } = await adoptionPending(false);
    expect(stableCreate(h.target, "Helper", provider.answer)).toBe(
      provider.made[0],
    );
    expect(provider.made).toHaveLength(1);
  });

  it("stops Stable at the end of its replay window with the request intact, so it never registers", async () => {
    const { h, provider, original, kept } = await adoptionPending(true);
    const createdAt = JSON.parse(kept ?? "{}").createdAt as number;
    const now = vi.spyOn(Date, "now");
    now.mockReturnValue(createdAt + RETRY_WINDOW - 1);
    expect(() => stableCreate(h.target, "Helper", provider.answer)).toThrow(
      "Creation was not confirmed",
    );
    now.mockReturnValue(createdAt + RETRY_WINDOW);
    for (const _retry of [1, 2])
      expect(() => stableCreate(h.target, "Helper", provider.answer)).toThrow(
        "cannot be retried safely",
      );
    expect(provider.made).toEqual([]);
    expect(JSON.parse(storage.get(slot(h.target)) ?? "{}")).toMatchObject({
      key: original,
      createdAt,
    });
  });

  it("is open only where the request is missing: Stable then sends a new key, which registers", async () => {
    const { h, provider } = await adoptionPending(true);
    storage.delete(slot(h.target));
    stableCreate(h.target, "Helper", provider.answer);
    expect(provider.made).toHaveLength(1);
  });

  it("releases the request once the winner opens here, so the name creates again in Stable and here", async () => {
    const { h, provider, original } = await adoptionPending(true);
    h.remote.opened?.({
      pubkey: provider.winner,
      community: provision.community,
    });
    expect(storage.has(slot(h.target))).toBe(false);

    await h.remote.provision(provision);
    expect(sent.at(-1)).toEqual({ key: expect.any(String), first: false });
    expect(sent.at(-1)?.key).not.toBe(original);
    expect(provider.made).toHaveLength(1);
  });

  it("leaves another account's creation of the same name alone, and holds this account's in other communities until the winner opens", async () => {
    const { h, provider, kept } = await adoptionPending(true);
    const other = `buzz.builderlab.registration.v1:${JSON.stringify([h.target, "account-b", "Helper"])}`;
    storage.set(
      other,
      JSON.stringify({ key: crypto.randomUUID(), createdAt: Date.now() }),
    );
    const theirs = storage.get(other);

    await expect(
      h.remote.provision({ ...provision, community: "wss://other.example" }),
    ).rejects.toThrow("waiting to be opened");

    expect(storage.get(other)).toBe(theirs);
    expect(storage.get(slot(h.target))).toBe(kept);
    expect(provider.made).toEqual([]);
  });
});

describe("Stable recovering a first agent's lost winning response", () => {
  async function lostWinner(replayFix: boolean) {
    const provider = registry(replayFix, false);
    const h = await beta(provider.answer);
    lose = true;
    await expect(
      h.remote.provision({ ...provision, firstAgent: true }),
    ).rejects.toThrow("Retry the same name");
    lose = false;
    return { h, provider };
  }

  it("before the registry's replay change gets a conflict, clears the request and registers a second agent on its next try", async () => {
    const { h, provider } = await lostWinner(false);
    expect(() => stableCreate(h.target, "Helper", provider.answer)).toThrow(
      "rejected 5",
    );
    stableCreate(h.target, "Helper", provider.answer);
    expect(provider.made).toHaveLength(2);
  });

  it("with it recovers the agent it made, on every retry", async () => {
    const { h, provider } = await lostWinner(true);
    expect(stableCreate(h.target, "Helper", provider.answer)).toBe(
      provider.made[0],
    );
    expect(stableCreate(h.target, "Helper", provider.answer)).toBe(
      provider.made[0],
    );
    expect(provider.made).toHaveLength(1);
  });
});

describe("a setup Beta provisioned as the first agent and Stable finished", () => {
  const listed = (
    h: Awaited<ReturnType<typeof beta>>,
    community = provision.community,
  ) => h.remote.provenance?.({ pubkey, community });

  it("recovers that exact agent's first-agent provenance once, from Beta's own record of it", async () => {
    const before = await beta();
    await before.remote.provision({ ...provision, firstAgent: true });
    stableCompletes();
    before.session.dispose();
    const after = await beta();

    expect(listed(after, "wss://other.example")).toBe(false);
    expect(listed(after)).toBe(true);
    expect(listed(after)).toBe(false);
  });

  it("recovers it from the first agent's scoped request when Stable replayed the lost response", async () => {
    const before = await beta();
    lose = true;
    await expect(
      before.remote.provision({ ...provision, firstAgent: true }),
    ).rejects.toThrow("Retry the same name");
    lose = false;
    stableReplays(before.target);
    stableCompletes();
    before.session.dispose();
    const after = await beta();

    expect(listed(after, "wss://other.example")).toBe(false);
    expect(listed(after)).toBe(true);
  });

  it("never treats an agent Stable created itself as the first agent, whatever its name", async () => {
    const h = await beta();
    await h.remote.provision({ ...provision, name: "Other", firstAgent: true });
    const intent = stable.registrationIntent(h.target, subject, "Helper");
    storage.set(
      `buzz.builderlab.adapter-identity.v1:${pubkey}`,
      JSON.stringify({
        target: h.target,
        subject,
        id: "provider-id",
        registration: intent,
      }),
    );
    stable.clearRegistration(intent);
    // A first agent's request of the same name and community, under another key.
    storage.set(
      `buzz.builderlab.registration.v1:${JSON.stringify([h.target, subject, "Helper", "first-agent", provision.community])}`,
      JSON.stringify({ key: crypto.randomUUID(), createdAt: Date.now() }),
    );

    expect(listed(h)).toBe(false);
  });
});
