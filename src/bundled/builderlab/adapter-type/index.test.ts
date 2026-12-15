import { createTestSession } from "../test-helpers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Host, HostResponse } from "../../../features/host/service";
import { createAgentClient, type OwnerIdentity } from "../agents/client";
import type { BuilderlabSession } from "../session";
import type { RelayData } from "../../../features/relay/service";
import { builderlabType } from "./index";
import { sessionTarget } from "../session";
import {
  pendingAdoption,
  rememberAdoption,
} from "../../../features/agents/adopt-existing-agent";

const pubkey = "ab".repeat(32);
const relay = {
  snapshot: () => ({ status: "disconnected", generation: 0 }),
  subscribe: () => () => {},
} as unknown as RelayData;
const proof = ["auth", "cd".repeat(32), "", "ef".repeat(64)] as const;
const config = {
  instructions: "",
  modelId: "one",
  reasoningEffort: "high",
  subject: "account-a",
};
const response = (value: unknown, status = 200): HostResponse => ({
  status,
  headers: {},
  body: JSON.stringify(value),
});
let storage = new Map<string, string>();
const pendingCreations = () =>
  [...storage.keys()].filter((key) =>
    key.startsWith("buzz.builderlab.registration.v1:"),
  );
const pendingFirstAgents = () =>
  pendingCreations().filter((key) => key.includes("first-agent"));
beforeEach(() => {
  vi.stubEnv("VITE_BUZZ_BUILDERLAB_URL", "https://builderlab.example");
  storage = new Map<string, string>();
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

async function fixture(subject = "account-a") {
  const account = {
    subject,
    email: "a@example.com",
    canUseRemoteAgents: true,
    canUseBuilderlabDecisions: false,
    canUseHostedTranscription: false,
  };
  const session = createTestSession(
    async () => ({ revision: "credential", account }),
    undefined,
    { request: (input) => host.request(input) },
  );
  await session.signIn();
  const request = vi.fn<Host["request"]>();
  const host: Host = {
    runCommand: vi.fn(),
    request: async (input) =>
      input.url.endsWith("/get-model-catalog")
        ? response({
            models: [
              {
                id: "one",
                display_name: "One",
                supported_reasoning_efforts: ["high"],
              },
            ],
          })
        : request(input),
  };
  const client = createAgentClient(session);
  const type = builderlabType(client, session, relay);
  if (!type.remote) throw new Error("Missing hosted adapter");
  return {
    account,
    request,
    session,
    client,
    type,
    remote: type.remote,
    bodies: () =>
      request.mock.calls.map(([input]) => JSON.parse(input.body ?? "{}")),
  };
}
const provision = {
  name: "Helper",
  community: "wss://agent.example",
  config,
  signal: new AbortController().signal,
};
const registration = {
  status: 1,
  agent_id: "provider-id",
  agent_pubkey: pubkey,
};
const removal = {
  pubkey,
  community: provision.community,
  signal: provision.signal,
};

it("replays deletion across restart and releases unfinished provisioning only after confirmed removal", async () => {
  const first = await fixture();
  first.request.mockResolvedValueOnce(response(registration));
  await first.remote.provision(provision);
  const firstKey = first.bodies()[0]?.idempotency_key;
  first.session.dispose();

  const restarted = await fixture();
  restarted.request.mockRejectedValueOnce(new Error("offline"));
  await expect(restarted.remote.remove(removal)).rejects.toThrow(
    "Could not reach",
  );
  restarted.request.mockResolvedValueOnce(response(registration));
  await restarted.remote.provision(provision);
  expect(restarted.bodies()[1]?.idempotency_key).toBe(firstKey);
  restarted.request.mockResolvedValue(response({ status: 3 }));
  await restarted.remote.remove(removal);
  await restarted.remote.remove(removal);
  const deletes = restarted.request.mock.calls.slice(2);
  expect(deletes).toHaveLength(2);
  for (const [input] of deletes)
    expect(JSON.parse(input.body ?? "{}")).toEqual({ agent_id: "provider-id" });
  restarted.request.mockResolvedValueOnce(response(registration));
  await restarted.remote.provision(provision);
  expect(restarted.bodies().at(-1)?.idempotency_key).not.toBe(firstKey);
});

it("rejects missing, unsupported, and different-account creation settings before registering", async () => {
  const h = await fixture();
  for (const selection of [
    undefined,
    { ...config, reasoningEffort: "low" },
    { ...config, subject: "other" },
  ])
    await expect(
      h.remote.provision({ ...provision, config: selection }),
    ).rejects.toThrow();
  expect(h.request).not.toHaveBeenCalled();
});

it("reserves a first agent for its community, and adopts the winner without configuring a loser", async () => {
  const h = await fixture();
  const winner = "cd".repeat(32);
  h.request.mockResolvedValueOnce(response(registration));
  await h.remote.provision({ ...provision, firstAgent: true });
  expect(h.bodies()[0]).toMatchObject({
    first_agent: true,
    community_url: provision.community,
  });
  h.request.mockResolvedValueOnce(
    response({ status: 12, agent_id: "other", agent_pubkey: winner }),
  );
  await expect(
    h.remote.activate({ ...provision, pubkey, auth: proof }),
  ).rejects.toMatchObject({ pubkey: winner });
  expect(
    h.request.mock.calls.map(([input]) => input.url.split("/").at(-1)),
  ).toEqual(["register-agent", "attest-agent"]);
});

it("keeps the winner an activation names pending, so the same name adopts it instead of registering again", async () => {
  const h = await fixture();
  const winner = "cd".repeat(32);
  h.request.mockResolvedValueOnce(response(registration));
  await h.remote.provision({ ...provision, firstAgent: true });
  h.request.mockResolvedValueOnce(
    response({ status: 12, agent_id: "other", agent_pubkey: winner }),
  );
  const adopted = await h.remote
    .activate({ ...provision, pubkey, auth: proof })
    .catch((error) => error);
  expect(adopted).toMatchObject({ pubkey: winner });
  const sent = h.request.mock.calls.length;
  await expect(
    h.client.register(
      provision.name,
      provision.signal,
      vi.fn(),
      undefined,
      undefined,
      undefined,
      provision.community,
    ),
  ).rejects.toMatchObject({ pubkey: winner, request: adopted.request });
  expect(h.request).toHaveBeenCalledTimes(sent);
});

it("lets an edited name be created in another community once a claim adopted in this one retires the lost request", async () => {
  const h = await fixture();
  const elsewhere = "wss://elsewhere.example";
  const edited = { ...provision, name: "Edited", firstAgent: true as const };
  h.request.mockRejectedValueOnce(new Error("offline"));
  await expect(h.remote.provision(edited)).rejects.toThrow(
    "Retry the same name",
  );
  expect(pendingFirstAgents()).toHaveLength(1);
  h.request.mockResolvedValue(response(registration));
  await h.remote.retire?.({ community: provision.community });
  expect(pendingCreations()).toEqual([]);
  await expect(
    h.remote.provision({ ...edited, community: elsewhere }),
  ).resolves.toMatchObject({ pubkey });
  expect(h.bodies().at(-1)).toMatchObject({
    agent_name: "Edited",
    community_url: elsewhere,
  });
});

it("keeps a retired request's neighbours: another community's lost request is left pending", async () => {
  const h = await fixture();
  const elsewhere = "wss://elsewhere.example";
  h.request.mockRejectedValueOnce(new Error("offline"));
  await expect(
    h.remote.provision({
      ...provision,
      name: "Edited",
      community: elsewhere,
      firstAgent: true,
    }),
  ).rejects.toThrow("Retry the same name");
  const kept = pendingFirstAgents();
  await h.remote.retire?.({ community: provision.community });
  expect(pendingFirstAgents()).toEqual(kept);
});

it("recovers an ordinary creation whose response was lost with its original key, and asks nothing when none is pending", async () => {
  const h = await fixture();
  const recover = { name: "Helper", ...removal };
  expect(await h.remote.recover?.(recover)).toBeUndefined();
  expect(h.request).not.toHaveBeenCalled();
  h.request.mockRejectedValueOnce(new Error("offline"));
  await expect(h.remote.provision(provision)).rejects.toThrow(
    "Retry the same name",
  );
  h.request.mockResolvedValue(response(registration));
  expect(await h.remote.recover?.(recover)).toEqual({ pubkey });
  expect(h.bodies()[1]).toEqual(h.bodies()[0]);
  expect(h.bodies()[1]).not.toHaveProperty("first_agent");
});

it("doesn't take a first agent's saved request for an ordinary creation to recover", async () => {
  const h = await fixture();
  h.request.mockRejectedValueOnce(new Error("offline"));
  await expect(
    h.remote.provision({ ...provision, firstAgent: true }),
  ).rejects.toThrow("Retry the same name");
  h.request.mockClear();
  expect(
    await h.remote.recover?.({ name: "Helper", ...removal }),
  ).toBeUndefined();
  expect(h.request).not.toHaveBeenCalled();
});

const other = "cd".repeat(32);
const fresh = "12".repeat(32);

it("keeps a first agent's creation until attestation is confirmed, unlike an ordinary one", async () => {
  const h = await fixture();
  h.request.mockResolvedValue(response(registration));
  await h.remote.provision(provision);
  h.request.mockResolvedValueOnce(response({ status: 99 }));
  await expect(
    h.remote.activate({ ...provision, pubkey, auth: proof }),
  ).rejects.toThrow();
  expect(pendingCreations()).toEqual([]);

  await h.remote.provision({ ...provision, name: "First", firstAgent: true });
  expect(pendingFirstAgents()).toHaveLength(1);
  h.request.mockResolvedValueOnce(
    response({ status: "ATTEST_AGENT_STATUS_AGENT_NOT_FOUND" }),
  );
  await expect(
    h.remote.activate({ ...provision, name: "First", pubkey, auth: proof }),
  ).rejects.toMatchObject({ name: "AgentNotFound" });
  expect(pendingFirstAgents()).toHaveLength(1);
  h.request.mockResolvedValue(response({ status: 1 }));
  await h.remote.activate({ ...provision, name: "First", pubkey, auth: proof });
  expect(pendingCreations()).toEqual([]);
  // Attested, it is never replayed, but stays the first agent.
  h.request.mockClear();
  expect(
    await h.remote.reregister?.({ ...provision, name: "First", pubkey }),
  ).toEqual({ pubkey, firstAgent: true });
  expect(h.request).not.toHaveBeenCalled();
});

it("replays a first agent's creation with its original key, and never swings back to the lost agent", async () => {
  const h = await fixture();
  h.request.mockResolvedValueOnce(response(registration));
  await h.remote.provision({ ...provision, firstAgent: true });
  const again = { ...provision, name: provision.name, pubkey };
  h.request.mockResolvedValueOnce(
    response({ ...registration, agent_id: "fresh-id", agent_pubkey: fresh }),
  );
  expect(await h.remote.reregister?.(again)).toEqual({
    pubkey: fresh,
    firstAgent: true,
  });
  h.request.mockResolvedValueOnce(
    response({ ...registration, agent_id: "fresh-id", agent_pubkey: fresh }),
  );
  expect(await h.remote.reregister?.({ ...again, pubkey: fresh })).toEqual({
    pubkey: fresh,
    firstAgent: true,
  });
  const [first, replay, replayed] = h.bodies();
  expect(replay).toEqual(first);
  expect(replayed).toEqual(first);
  expect(first).toMatchObject({
    first_agent: true,
    community_url: provision.community,
  });
});

it.each([401, 403])(
  "replays a first agent's creation with its original key after a refused %s replay",
  async (status) => {
    const h = await fixture();
    h.request.mockResolvedValueOnce(response(registration));
    await h.remote.provision({ ...provision, firstAgent: true });
    const again = { ...provision, pubkey };
    for (let refused = 0; refused < 2; refused++) {
      h.request.mockResolvedValueOnce(response({}, status));
      await expect(h.remote.reregister?.(again)).rejects.toThrow();
    }
    h.request.mockResolvedValueOnce(response(registration));
    expect(await h.remote.reregister?.(again)).toEqual({
      pubkey,
      firstAgent: true,
    });
    const keys = h.bodies().map((body) => body.idempotency_key);
    expect(keys).toEqual(Array(4).fill(keys[0]));
    h.request.mockResolvedValueOnce(response({}, status));
    await expect(h.remote.reregister?.(again)).rejects.toThrow();
    // Past the replay window, it is attested as the agent it made.
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 7 * 86_400_000);
    h.request.mockClear();
    h.request.mockResolvedValue(response(registration));
    expect(await h.remote.reregister?.(again)).toEqual({
      pubkey,
      firstAgent: true,
    });
    expect(h.request).not.toHaveBeenCalled();
    h.request.mockResolvedValue(response({ status: 1 }));
    await h.remote.activate({ ...provision, pubkey, auth: proof });
    expect(h.request.mock.calls[0]?.[0].url).toMatch(/\/attest-agent$/);
    expect(h.bodies()[0]).toMatchObject({ agent_pubkey: pubkey });
  },
);

it("attests a first agent whose saved creation has no recorded age once its pending one is gone, never registering it again", async () => {
  const h = await fixture();
  h.request.mockResolvedValueOnce(response(registration));
  await h.remote.provision({ ...provision, firstAgent: true });
  // As an earlier build saved it.
  const key = `buzz.builderlab.adapter-identity.v1:${pubkey}`;
  const saved = JSON.parse(storage.get(key) ?? "{}");
  delete saved.registration.createdAt;
  storage.set(key, JSON.stringify(saved));
  for (const pending of pendingCreations()) storage.delete(pending);
  h.request.mockClear();
  expect(await h.remote.reregister?.({ ...provision, pubkey })).toEqual({
    pubkey,
    firstAgent: true,
  });
  expect(h.request).not.toHaveBeenCalled();
});

it("signs in before reading a saved agent to resume its setup", async () => {
  const h = await fixture();
  h.request.mockResolvedValueOnce(response(registration));
  await h.remote.provision(provision);
  h.request.mockResolvedValue(
    response({ ...registration, agent_id: "first-id", agent_pubkey: other }),
  );
  await h.remote.provision({ ...provision, name: "First", firstAgent: true });
  h.session.signOut();
  const acquire = vi
    .spyOn(h.session, "ensureSignedIn")
    .mockImplementation(async () => void (await h.session.signIn()));
  expect(await h.remote.reregister?.({ ...provision, pubkey })).toEqual({
    pubkey,
  });
  expect(
    await h.remote.reregister?.({ ...provision, name: "First", pubkey: other }),
  ).toEqual({ pubkey: other, firstAgent: true });
  expect(acquire).toHaveBeenCalledTimes(2);
});

it("attests a first agent whose creation is too old to replay, never registering it under a new key", async () => {
  const h = await fixture();
  h.request.mockResolvedValueOnce(response(registration));
  await h.remote.provision({ ...provision, firstAgent: true });
  const later = vi
    .spyOn(Date, "now")
    .mockReturnValue(Date.now() + 7 * 86_400_000);
  try {
    h.request.mockClear();
    const again = { ...provision, pubkey };
    expect(await h.remote.reregister?.(again)).toEqual({
      pubkey,
      firstAgent: true,
    });
    expect(await h.remote.reregister?.(again)).toEqual({
      pubkey,
      firstAgent: true,
    });
    expect(h.request).not.toHaveBeenCalled();
    h.request.mockResolvedValue(response({ status: 1 }));
    await h.remote.activate({ ...provision, pubkey, auth: proof });
    expect(h.request.mock.calls[0]?.[0].url).toMatch(/\/attest-agent$/);
    expect(h.bodies()[0]).toMatchObject({ agent_pubkey: pubkey });
    expect(pendingCreations()).toEqual([]);
  } finally {
    later.mockRestore();
  }
});

it("adopts the winner when replaying a first agent's creation finds another device holds the reservation", async () => {
  const h = await fixture();
  h.request.mockResolvedValueOnce(response(registration));
  await h.remote.provision({ ...provision, firstAgent: true });
  h.request.mockResolvedValueOnce(
    response({ status: 7, agent_id: "winner", agent_pubkey: other }),
  );
  await expect(
    h.remote.reregister?.({ ...provision, pubkey }),
  ).rejects.toMatchObject({ pubkey: other });
  // Only the copy the Stable build replays is kept, until the adoption ends.
  expect(pendingFirstAgents()).toEqual([]);
  expect(pendingCreations()).toHaveLength(1);
  expect(
    JSON.parse(storage.get(pendingCreations()[0] ?? "") ?? "{}"),
  ).toMatchObject({
    key: h.bodies()[0]?.idempotency_key,
    adopting: provision.community,
  });
  expect(h.request).toHaveBeenCalledTimes(2);
});

it("saves all creation settings only after attestation and propagates a failed save", async () => {
  const h = await fixture();
  h.request.mockResolvedValueOnce(response(registration));
  await h.remote.provision(provision);
  h.request.mockResolvedValueOnce(response({ status: 1 }));
  h.request.mockRejectedValueOnce(new Error("offline"));
  await expect(
    h.remote.activate({ ...provision, pubkey, auth: proof }),
  ).rejects.toThrow("Could not reach");
  expect(
    h.request.mock.calls.map(([input]) => input.url.split("/").at(-1)),
  ).toEqual(["register-agent", "attest-agent", "update-agent"]);
  expect(h.bodies().at(-1)).toEqual({
    agent_pubkey: pubkey,
    agent_instructions: "",
    model_id: "one",
    reasoning_effort: "high",
  });
  h.request.mockResolvedValueOnce(response({ status: 2 }));
  await expect(
    h.remote.activate({ ...provision, pubkey, auth: proof }),
  ).rejects.toThrow("setup was not confirmed");
  expect(
    h.request.mock.calls.filter(([input]) =>
      input.url.endsWith("/update-agent"),
    ),
  ).toHaveLength(1);
});

it.each(["account", "server"])(
  "refuses activation and deletion through a different %s",
  async (changed) => {
    const first = await fixture();
    first.request.mockResolvedValueOnce(response(registration));
    await first.remote.provision(provision);
    first.session.dispose();
    if (changed === "server")
      vi.stubEnv("VITE_BUZZ_BUILDERLAB_URL", "https://other.example");
    const other = await fixture(
      changed === "account" ? "account-b" : "account-a",
    );
    const refusal =
      changed === "account"
        ? "account that created"
        : "another Builderlab server";
    await expect(
      other.remote.activate({ ...provision, pubkey, auth: proof }),
    ).rejects.toThrow(refusal);
    other.session.signOut();
    await expect(other.remote.remove(removal)).rejects.toThrow(refusal);
    expect(other.request).not.toHaveBeenCalled();
  },
);

it.each(["activation", "creation"])(
  "aborts %s when the selection moves it to another server",
  async (operation) => {
    const h = await fixture();
    // The selection's session: the same account until it moves server.
    let target: string | undefined;
    const listeners = new Set<() => void>();
    const selected: BuilderlabSession = {
      ...h.session,
      get target() {
        return target;
      },
      subscribe(listener) {
        listeners.add(listener);
        const stop = h.session.subscribe(listener);
        return () => {
          listeners.delete(listener);
          stop();
        };
      },
    };
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached = () => {};
    const holding = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const owner: OwnerIdentity = {
      key: async () => {
        reached();
        await held;
        return "12".repeat(32);
      },
      signBinding: async () => ({}),
    };
    const remote = builderlabType(
      createAgentClient(selected, owner),
      selected,
      relay,
    ).remote;
    if (!remote) throw new Error("Missing hosted adapter");
    let pending: Promise<unknown>;
    if (operation === "activation") {
      pending = remote.activate({ ...provision, pubkey, auth: proof });
      await holding;
    } else {
      h.request.mockImplementationOnce(async () => {
        reached();
        await held;
        return response(registration);
      });
      pending = remote.provision(provision);
      await holding;
    }
    target = "https://peer.example/api";
    for (const listener of [...listeners]) listener();
    release();
    await expect(pending).rejects.toThrow("another Builderlab server");
    expect(
      h.request.mock.calls.map(([input]) => input.url.split("/").at(-1)),
    ).toEqual(operation === "activation" ? [] : ["register-agent"]);
    expect(
      localStorage.getItem(`buzz.builderlab.adapter-identity.v1:${pubkey}`),
    ).toBeNull();
  },
);

it("looks up an agent from another device and retains its ID before a failed deletion", async () => {
  const h = await fixture();
  h.request
    .mockResolvedValueOnce(
      response({
        status: 1,
        agents: [
          {
            agent_id: "provider-id",
            agent_pubkey: pubkey,
            agent_name: "Helper",
            status: 2,
          },
        ],
      }),
    )
    .mockRejectedValueOnce(new Error("connection lost"));
  await expect(h.remote.remove(removal)).rejects.toThrow("Could not reach");
  const again = builderlabType(h.client, h.session, relay).remote;
  if (!again) throw new Error("Missing hosted adapter");
  h.request.mockResolvedValueOnce(response({ status: 3 }));
  await again.remove(removal);
  expect(h.request).toHaveBeenLastCalledWith(
    expect.objectContaining({
      body: JSON.stringify({ agent_id: "provider-id" }),
    }),
  );
});

it("does not infer provider deletion from absence in an unrecognized account", async () => {
  const h = await fixture();
  h.request.mockResolvedValueOnce(response({ status: 1, agents: [] }));
  await expect(h.remote.remove(removal)).rejects.toThrow(
    "not found in this Builderlab account",
  );
  expect(h.request).toHaveBeenCalledOnce();
});

const place = {
  community: "wss://agent.example",
  channelId: "channel-1",
  threadRootId: "root-1",
};
const interruption = { pubkey, ...place, signal: provision.signal };
const listing = response({
  status: 1,
  agents: [
    {
      agent_id: "provider-id",
      agent_pubkey: pubkey,
      agent_name: "Helper",
      status: 2,
    },
  ],
});

it("stops a turn with the agent ID saved when it was provisioned", async () => {
  const h = await fixture();
  h.request.mockResolvedValueOnce(response(registration));
  await h.remote.provision(provision);
  h.request.mockResolvedValueOnce(response({ status: 1 }));
  expect(await h.remote.interrupt?.(interruption)).toBe(true);
  expect(h.request).toHaveBeenCalledTimes(2);
  expect(h.request).toHaveBeenLastCalledWith(
    expect.objectContaining({
      url: expect.stringContaining("/cancel-agent-turn"),
      body: JSON.stringify({
        agent_id: "provider-id",
        community: "agent.example",
        channel_id: "channel-1",
        thread_root_event_id: "root-1",
      }),
    }),
  );
});

it("looks up an agent from another device to stop its turn", async () => {
  const h = await fixture();
  h.request
    .mockResolvedValueOnce(listing)
    .mockResolvedValueOnce(response({ status: 2 }));
  expect(await h.remote.interrupt?.(interruption)).toBe(false);
  expect(h.request).toHaveBeenCalledTimes(2);
  expect(h.bodies()[1]).toMatchObject({ agent_id: "provider-id" });
  // The ID is remembered, so a second stop needs no lookup.
  h.request.mockResolvedValueOnce(response({ status: 1 }));
  expect(await h.remote.interrupt?.(interruption)).toBe(true);
  expect(h.request).toHaveBeenCalledTimes(3);
});

it("does not stop a turn for an agent outside the signed-in account", async () => {
  const h = await fixture();
  h.request.mockResolvedValueOnce(response({ status: 1, agents: [] }));
  await expect(h.remote.interrupt?.(interruption)).rejects.toThrow(
    "not found in this Builderlab account",
  );
  expect(h.request).toHaveBeenCalledOnce();
});

it("rejects a stop at once when signed out, without signing in or reaching Builderlab", async () => {
  const acquire = vi.fn(async () => ({
    revision: "credential",
    account: {
      subject: "account-a",
      email: "a@example.com",
      canUseRemoteAgents: true,
      canUseBuilderlabDecisions: false,
      canUseHostedTranscription: false,
    },
  }));
  const session = createTestSession(acquire, undefined, {
    request: (input) => request(input),
  });
  const request = vi.fn<Host["request"]>();
  const client = createAgentClient(session);
  const remote = builderlabType(client, session, relay).remote;
  if (!remote?.interrupt) throw new Error("Missing hosted adapter");
  await expect(remote.interrupt(interruption)).rejects.toThrow(
    "Sign in to Builderlab first.",
  );
  expect(acquire).not.toHaveBeenCalled();
  expect(session.snapshot().status).toBe("signed-out");
  expect(request).not.toHaveBeenCalled();
});

it.each([config, undefined])(
  "signs in to finish setup after a restart signed it out (config %o)",
  async (saved) => {
    const first = await fixture();
    first.request.mockResolvedValueOnce(response(registration));
    await first.remote.provision(provision);
    first.session.signOut();
    first.request.mockResolvedValue(response({ status: 1 }));
    await first.remote.activate({
      ...provision,
      config: saved,
      pubkey,
      auth: proof,
    });
    expect(first.session.snapshot().status).toBe("signed-in");
    expect(first.bodies()[1]).toMatchObject({ agent_pubkey: pubkey });
  },
);

it("supplies the Settings and Activity tabs", async () => {
  const { type } = await fixture();
  expect(type.tabs?.map(({ title, role }) => [title, role])).toEqual([
    ["Settings", "settings"],
    ["Activity", "activity"],
  ]);
});

it("sends the picture when provisioning and publishes profile changes through Beekeeper", async () => {
  const h = await fixture();
  const picture = "https://example.test/sky.png";
  h.request
    .mockResolvedValueOnce(response(registration))
    .mockResolvedValueOnce(response({}));
  await expect(h.remote.provision({ ...provision, picture })).resolves.toEqual({
    pubkey,
    picture,
  });
  expect(h.bodies()[0]).toMatchObject({ agent_picture_url: picture });
  await h.remote.profile({
    pubkey,
    community: provision.community,
    name: "Sea",
    signal: provision.signal,
  });
  expect(h.request).toHaveBeenLastCalledWith(
    expect.objectContaining({
      url: expect.stringContaining("/update-agent-profile"),
      body: JSON.stringify({
        agent_pubkey: pubkey,
        community_url: provision.community,
        agent_name: "Sea",
        agent_picture_url: "",
      }),
    }),
  );
});

const withInstructions = (instructions: string, status = 2) =>
  response({
    status: 1,
    agents: [
      {
        agent_id: "provider-id",
        agent_pubkey: pubkey,
        agent_name: "Helper",
        status,
        agent_instructions: instructions,
      },
    ],
  });
const edit = {
  pubkey,
  community: provision.community,
  signal: provision.signal,
};

it("reads a hosted agent's instructions from the account's listing", async () => {
  const h = await fixture();
  h.request.mockResolvedValueOnce(withInstructions("Be brief."));
  expect(await h.remote.instructions?.get(edit)).toBe("Be brief.");
  expect(h.request).toHaveBeenLastCalledWith(
    expect.objectContaining({ url: expect.stringContaining("/list-agents") }),
  );
  h.request.mockResolvedValueOnce(listing);
  expect(await h.remote.instructions?.get(edit)).toBe("");
});

it("replaces a hosted agent's instructions with the provider's update", async () => {
  const h = await fixture();
  h.request
    .mockResolvedValueOnce(withInstructions("Be brief."))
    .mockResolvedValueOnce(response({ status: 1 }));
  await h.remote.instructions?.set({ ...edit, instructions: "Be kind." });
  expect(h.bodies()[1]).toEqual({
    agent_pubkey: pubkey,
    agent_instructions: "Be kind.",
  });
  expect(h.request).toHaveBeenLastCalledWith(
    expect.objectContaining({ url: expect.stringContaining("/update-agent") }),
  );
});

it("never starts browser login to read or replace a hosted agent's instructions", async () => {
  const h = await fixture();
  h.session.signOut();
  const acquire = vi.spyOn(h.session, "ensureSignedIn");
  await expect(h.remote.instructions?.get(edit)).rejects.toThrow(
    "Sign in to Builderlab first.",
  );
  await expect(
    h.remote.instructions?.set({ ...edit, instructions: "Be kind." }),
  ).rejects.toThrow("Sign in to Builderlab first.");
  expect(acquire).not.toHaveBeenCalled();
  expect(h.request).not.toHaveBeenCalled();
});

it("refuses instructions the provider cannot take, and an agent it does not list", async () => {
  const h = await fixture();
  h.request.mockResolvedValueOnce(withInstructions("Be brief."));
  await expect(
    h.remote.instructions?.set({ ...edit, instructions: "x".repeat(20_001) }),
  ).rejects.toThrow("up to 20000 characters");
  // Only Active agents take an edit, as in Builderlab's own settings.
  h.request.mockResolvedValueOnce(withInstructions("Be brief.", 1));
  await expect(
    h.remote.instructions?.set({ ...edit, instructions: "Be kind." }),
  ).rejects.toThrow("Only Active agents");
  h.request.mockResolvedValueOnce(response({ status: 1 }));
  await expect(h.remote.instructions?.get(edit)).rejects.toThrow(
    "Agent not found in this Builderlab account.",
  );
});

it("adopts the owner's first agent from an enqueue answering use_existing, writing nothing for it", async () => {
  const h = await fixture();
  const winner = "ab".repeat(32);
  h.request.mockResolvedValueOnce(
    response({ use_existing: true, agent_pubkey: winner }),
  );
  await expect(
    h.remote.welcome?.enqueue({
      pubkey,
      community: provision.community,
      channel: "dm-1",
      signal: new AbortController().signal,
    }),
  ).rejects.toMatchObject({ name: "AdoptExistingAgent", pubkey: winner });
  expect(h.request).toHaveBeenCalledOnce();
  expect(h.bodies()).toEqual([
    {
      agent_pubkey: pubkey,
      community_url: provision.community,
      channel_id: "dm-1",
    },
  ]);
});
it("claims and enqueues the owner's welcome through Beekeeper, never starting sign-in", async () => {
  const h = await fixture();
  const claim = {
    agent_pubkey: pubkey,
    channel_id: "dm-1",
    state: "pending",
  };
  h.request.mockResolvedValue(response(claim));
  const signal = new AbortController().signal;
  expect(
    await h.remote.welcome?.claim({ community: provision.community, signal }),
  ).toEqual({ agent: pubkey, channel: "dm-1", state: "pending" });
  expect(
    await h.remote.welcome?.enqueue({
      pubkey,
      community: provision.community,
      channel: "dm-1",
      signal,
    }),
  ).toEqual({ agent: pubkey, channel: "dm-1", state: "pending" });
  expect(h.bodies()).toEqual([
    { community_url: provision.community },
    {
      agent_pubkey: pubkey,
      community_url: provision.community,
      channel_id: "dm-1",
    },
  ]);
  h.request.mockClear();
  h.session.signOut();
  const acquire = vi.spyOn(h.session, "ensureSignedIn");
  const welcome = { community: provision.community, signal };
  await expect(h.remote.welcome?.claim(welcome)).rejects.toThrow(
    "Sign in to Builderlab first.",
  );
  await expect(
    h.remote.welcome?.enqueue({ ...welcome, pubkey, channel: "dm-1" }),
  ).rejects.toThrow("Sign in to Builderlab first.");
  expect(acquire).not.toHaveBeenCalled();
  expect(h.request).not.toHaveBeenCalled();
});

it("resumes the saved adoption on Finish setup past the replay window, never the losing agent", async () => {
  const h = await fixture();
  h.request.mockResolvedValueOnce(response(registration));
  await h.remote.provision({ ...provision, firstAgent: true });
  const winner = "cd".repeat(32);
  h.request.mockResolvedValueOnce(
    response({ status: 12, agent_pubkey: winner }),
  );
  await expect(
    h.remote.activate({ ...provision, pubkey, auth: proof }),
  ).rejects.toMatchObject({ name: "AdoptExistingAgent", pubkey: winner });
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 7 * 86_400_000);
  h.request.mockClear();

  await expect(
    h.remote.reregister?.({ ...provision, pubkey }),
  ).rejects.toMatchObject({ name: "AdoptExistingAgent", pubkey: winner });
  expect(h.request).not.toHaveBeenCalled();
});

it("keeps a first agent's provenance when an ordinary creation recovers its lost request", async () => {
  const h = await fixture();
  h.request.mockRejectedValueOnce(new Error("offline"));
  await expect(
    h.remote.provision({ ...provision, firstAgent: true }),
  ).rejects.toThrow("Retry the same name");
  h.request.mockResolvedValue(response(registration));
  const made = await h.remote.provision(provision);
  expect(h.bodies()[1]).toMatchObject({
    first_agent: true,
    community_url: provision.community,
  });
  expect(made).toMatchObject({ pubkey, firstAgent: true });
  const saved = JSON.parse(
    storage.get(`buzz.builderlab.adapter-identity.v1:${pubkey}`) ?? "{}",
  );
  expect(saved.first).toEqual({ community: provision.community });
});

it("does not take another community's lost first-agent request for an ordinary creation", async () => {
  const h = await fixture();
  h.request.mockRejectedValueOnce(new Error("offline"));
  await expect(
    h.remote.provision({ ...provision, firstAgent: true }),
  ).rejects.toThrow("Retry the same name");
  h.request.mockClear();
  await expect(
    h.remote.provision({ ...provision, community: "wss://other.example" }),
  ).rejects.toThrow("another community");
  expect(h.request).not.toHaveBeenCalled();
});

const ordinarySlotKey = () =>
  pendingCreations().find((key) => !key.includes("first-agent")) ?? "";
const slotKey = () => JSON.parse(storage.get(ordinarySlotKey()) ?? "null")?.key;

it("sends a first agent's request only after a recovered ordinary request's slot is released while it still holds that request's key", async () => {
  const h = await fixture();
  h.request.mockRejectedValueOnce(new Error("offline"));
  await expect(h.remote.provision(provision)).rejects.toThrow(
    "Retry the same name",
  );
  h.request.mockResolvedValue(response(registration));
  expect(await h.remote.recover?.({ name: "Helper", ...removal })).toEqual({
    pubkey,
  });
  const ordinary = slotKey();
  h.request.mockClear();
  await expect(
    h.remote.provision({ ...provision, firstAgent: true }),
  ).rejects.toThrow("still pending");
  expect(h.request).not.toHaveBeenCalled();
  expect(slotKey()).toBe(ordinary);
  expect(pendingFirstAgents()).toHaveLength(1);

  h.remote.release?.({ pubkey });
  expect(slotKey()).not.toBe(ordinary);
  await h.remote.provision({ ...provision, firstAgent: true });
  expect(h.bodies()[0]).toMatchObject({ first_agent: true });
  expect(slotKey()).toBe(h.bodies()[0]?.idempotency_key);
});

it("leaves a slot that no longer holds the recovered request's key, so the first agent's request keeps waiting", async () => {
  const h = await fixture();
  h.request.mockRejectedValueOnce(new Error("offline"));
  await expect(h.remote.provision(provision)).rejects.toThrow(
    "Retry the same name",
  );
  h.request.mockResolvedValue(response(registration));
  await h.remote.recover?.({ name: "Helper", ...removal });
  const slot = ordinarySlotKey();
  const other = "6f1c2a4e-1b2d-4c3e-8f40-0123456789ab";
  storage.set(slot, JSON.stringify({ key: other, createdAt: Date.now() }));
  h.remote.release?.({ pubkey });
  expect(slotKey()).toBe(other);
  h.request.mockClear();
  await expect(
    h.remote.provision({ ...provision, firstAgent: true }),
  ).rejects.toThrow("still pending");
  expect(h.request).not.toHaveBeenCalled();
});

it("sends no registration while the copy for the older version can't be saved, then repairs it on retry with the original key", async () => {
  const h = await fixture();
  const set = localStorage.setItem.bind(localStorage);
  let broken = true;
  vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
    if (
      broken &&
      key.endsWith(
        JSON.stringify([
          "https://builderlab.example/api/goose",
          "account-a",
          "Helper",
        ]),
      )
    )
      throw new Error("quota");
    set(key, value);
  });
  await expect(
    h.remote.provision({ ...provision, firstAgent: true }),
  ).rejects.toThrow("older version");
  expect(h.request).not.toHaveBeenCalled();
  const [record] = pendingFirstAgents();
  const original = JSON.parse(storage.get(record ?? "") ?? "{}").key;
  broken = false;
  h.request.mockResolvedValueOnce(response(registration));
  await h.remote.provision({ ...provision, firstAgent: true });
  expect(h.bodies()[0]?.idempotency_key).toBe(original);
  expect(slotKey()).toBe(original);
});

it("points a saved first agent's setup at the copy the older version replays", async () => {
  const h = await fixture();
  h.request.mockResolvedValueOnce(response(registration));
  await h.remote.provision({ ...provision, firstAgent: true });
  const saved = JSON.parse(
    storage.get(`buzz.builderlab.adapter-identity.v1:${pubkey}`) ?? "{}",
  );
  expect(saved.registration.storageKey).toBe(ordinarySlotKey());
  expect(saved.registration.key).toBe(h.bodies()[0]?.idempotency_key);
});

it("ends only the signed-in account's pending adoption of an opened agent in its community", async () => {
  const h = await fixture();
  const target = sessionTarget(h.session);
  const mine = [target, "account-a", "Nova", provision.community] as const;
  const theirs = [target, "account-b", "Nova", provision.community] as const;
  const elsewhere = [
    target,
    "account-a",
    "Nova",
    "wss://other.example",
  ] as const;
  for (const scope of [mine, theirs, elsewhere])
    rememberAdoption(scope, pubkey, "request-1");
  h.remote.opened?.({ pubkey, community: provision.community });
  expect(pendingAdoption(mine)).toBeUndefined();
  expect(pendingAdoption(theirs)).toMatchObject({ pubkey });
  expect(pendingAdoption(elsewhere)).toMatchObject({ pubkey });
});

it("offers no attention session once the account loses remote agents in the same sign-in", async () => {
  const h = await fixture();
  expect(h.remote.attention?.session?.()).toBeDefined();
  h.account.canUseRemoteAgents = false;
  expect(h.remote.attention?.session?.()).toBeUndefined();
});

it("starts a new agent only on a model the catalog suggests, never starting sign-in", async () => {
  const h = await fixture();
  const signal = new AbortController().signal;
  await expect(h.type.startingConfig?.(signal)).rejects.toThrow(
    "Builderlab didn’t suggest a model for a new agent.",
  );
  h.session.signOut();
  const acquire = vi.spyOn(h.session, "ensureSignedIn");
  await expect(h.type.startingConfig?.(signal)).rejects.toThrow(
    "Sign in to Builderlab first.",
  );
  expect(acquire).not.toHaveBeenCalled();
});
