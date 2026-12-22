import { createHash } from "node:crypto";
import { schnorr } from "@noble/curves/secp256k1.js";
import { bytesToHex } from "nostr-tools/utils";
import { afterEach, expect, it, vi } from "vitest";
import { UnattestedProfile } from "../relay/identity-archives";
import { PublishRejected } from "../relay/outbox";
import { createRelaySession } from "../relay/session";
import { archiveRelay, keypair, signed, type Key } from "../relay/testing";
import {
  type OwnerConsent,
  publishAgentRecord,
  removeAgentFromChannels,
  removeRelayAgent,
} from "./relay-removal";

const viewer = keypair(),
  relay = keypair(),
  agent = keypair(),
  stranger = keypair();
const owners: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of owners.splice(0)) await dispose();
});
function authTag(owner: Key) {
  const digest = createHash("sha256")
    .update(`nostr:agent-auth:${agent.pubkey}:`)
    .digest();
  return [
    "auth",
    owner.pubkey,
    "",
    bytesToHex(schnorr.sign(new Uint8Array(digest), owner.secret)),
  ];
}
function attested(owner: Key) {
  return signed(agent, {
    kind: 0,
    content: JSON.stringify({ name: "Agent", is_agent: true }),
    tags: [authTag(owner)],
  });
}
function setup(
  owner: Key = viewer,
  channels: Record<string, string[]> = {
    [`${"a".repeat(8)}-channel`]: [agent.pubkey, viewer.pubkey],
  },
  configure: (fixture: ReturnType<typeof archiveRelay>) => void = () => {},
) {
  const fixture = archiveRelay(viewer, relay, [attested(owner)], {}, channels);
  configure(fixture);
  const instance = createRelaySession(fixture.transport, {
    outboxStorage: { load: () => [], save: () => {} },
  });
  const operations: {
    controller: AbortController;
    release(): void;
    outcome: Promise<PromiseSettledResult<void>[]>;
  }[] = [];
  const dispose = async () => {
    for (const operation of operations) {
      operation.controller.abort();
      operation.release();
    }
    await Promise.all(operations.map(({ outcome }) => outcome));
    instance.dispose();
  };
  owners.push(dispose);
  const remove = (
    signal = new AbortController().signal,
    release = () => {},
    owner?: OwnerConsent,
  ) => {
    const controller = new AbortController();
    const removal = removeRelayAgent(
      instance.session,
      viewer.pubkey,
      agent.pubkey,
      AbortSignal.any([signal, controller.signal]),
      owner,
    );
    // Observe rejection immediately; retain it for the caller's assertion.
    operations.push({
      controller,
      release,
      outcome: Promise.allSettled([removal]),
    });
    return removal;
  };
  return { fixture, instance, remove };
}
const coordinate = () => `30177:${viewer.pubkey}:${agent.pubkey}`;

it("archives, deletes the owner record, then removes channel memberships", async () => {
  const { fixture, instance, remove } = setup();
  await remove();
  expect(fixture.published.map((event) => event.kind)).toEqual([9035, 5, 9001]);
  const deletion = fixture.published[1];
  expect(deletion?.pubkey).toBe(viewer.pubkey);
  expect(deletion?.content).toBe("");
  // The outbox adds its client-id; the native signer admits exactly this shape.
  expect(deletion?.tags).toEqual([
    ["a", coordinate()],
    ["client-id", expect.any(String)],
  ]);
  expect(fixture.deleted).toEqual(new Set([coordinate()]));
  expect(Object.values(fixture.channels).flat()).not.toContain(agent.pubkey);
  expect(fixture.archived.has(agent.pubkey)).toBe(true);
  expect(instance.session.outbox?.snapshot()).toEqual([]);
});

it("without an archive consent path removes nothing", async () => {
  const { fixture, remove } = setup(stranger);
  await expect(remove()).rejects.toThrow(
    "You can no longer archive this identity",
  );
  expect(fixture.published).toEqual([]);
  expect(fixture.deleted).toEqual(new Set());
});

it("archives an owned agent whose profile proves nothing once its own profile is republished naming its owner", async () => {
  const { fixture, remove } = setup(stranger);
  const issued = authTag(viewer);
  await remove(undefined, undefined, {
    issue: async () => issued,
    // The agent's own profile, naming its saved owner.
    attest: async () => {
      fixture.publishProfile(
        signed(agent, {
          kind: 0,
          content: JSON.stringify({ name: "Agent", bot: true }),
          tags: [authTag(viewer)],
          created_at: 1_700_000_001,
        }),
      );
    },
  });
  expect(fixture.published.map((event) => event.kind)).toEqual([9035, 5, 9001]);
  expect(fixture.published[0]?.tags).toContainEqual(issued);
  expect(fixture.archived.has(agent.pubkey)).toBe(true);
});

it("an owned agent whose profile proves nothing and can't be republished stays", async () => {
  const { fixture, remove } = setup(stranger);
  await expect(
    remove(undefined, undefined, { issue: async () => authTag(viewer) }),
  ).rejects.toBeInstanceOf(UnattestedProfile);
  expect(fixture.published).toEqual([]);
  expect(fixture.deleted).toEqual(new Set());
});

it("a refused archive stops the later steps and a retry finishes them", async () => {
  const { fixture, remove } = setup();
  fixture.script.fail = new PublishRejected("restricted: not authorized");
  await expect(remove()).rejects.toThrow("restricted: not authorized");
  expect(fixture.published).toEqual([]);
  expect(fixture.archived.has(agent.pubkey)).toBe(false);
  delete fixture.script.fail;
  await remove();
  expect(fixture.published.map((event) => event.kind)).toEqual([9035, 5, 9001]);
});

it("a refused record deletion fails Remove; the retry does not archive again", async () => {
  const { fixture, remove } = setup();
  fixture.removal.fail = new Error("restricted: not authorized");
  fixture.removal.failKind = 5;
  await expect(remove()).rejects.toThrow("restricted: not authorized");
  expect(fixture.published.map((event) => event.kind)).toEqual([9035]);
  expect(fixture.deleted.size).toBe(0);
  delete fixture.removal.fail;
  await remove();
  expect(fixture.published.map((event) => event.kind)).toEqual([9035, 5, 9001]);
  expect(fixture.deleted).toEqual(new Set([coordinate()]));
});

it("a refused channel removal does not fail Remove or leave outbox work", async () => {
  const { fixture, instance, remove } = setup();
  fixture.removal.fail = new Error("restricted: not authorized");
  fixture.removal.failKind = 9001;
  await remove();
  expect(fixture.published.map((event) => event.kind)).toEqual([9035, 5]);
  expect(fixture.archived.has(agent.pubkey)).toBe(true);
  expect(fixture.deleted).toEqual(new Set([coordinate()]));
  expect(Object.values(fixture.channels).flat()).toContain(agent.pubkey);
  expect(instance.session.outbox?.snapshot()).toEqual([]);
});

it("skips archived channels, where the relay refuses membership changes", async () => {
  const active = `${"a".repeat(8)}-channel`,
    archived = `${"b".repeat(8)}-channel`;
  const { fixture, instance } = setup(viewer, {
    [active]: [agent.pubkey, viewer.pubkey],
    [archived]: [agent.pubkey, viewer.pubkey],
  });
  fixture.archivedChannels.add(archived);
  const loaded = [
    { id: active, members: [agent.pubkey] },
    { id: archived, members: [agent.pubkey] },
  ];
  await removeAgentFromChannels(
    {
      ...instance.session,
      channels: { list: () => ({ channels: loaded }) },
    } as unknown as typeof instance.session,
    agent.pubkey,
    new AbortController().signal,
  );
  expect(fixture.published.map((event) => event.tags[0])).toEqual([
    ["h", active],
  ]);
  expect(fixture.channels[active]).not.toContain(agent.pubkey);
  expect(fixture.channels[archived]).toContain(agent.pubkey);
  expect(instance.session.outbox?.snapshot()).toEqual([]);
});

it("signs a new channel removal instead of resending one the relay would refuse as stale", async () => {
  const { fixture, instance } = setup();
  const removeFromChannels = () =>
    removeAgentFromChannels(
      instance.session,
      agent.pubkey,
      new AbortController().signal,
    );
  fixture.removal.fail = new Error("restricted: not authorized");
  fixture.removal.failKind = 9001;
  await expect(removeFromChannels()).rejects.toThrow();
  const [stale] = instance.session.outbox?.snapshot() ?? [];
  expect(stale?.event.kind).toBe(9001);
  delete fixture.removal.fail;
  // Past the relay's 15-minute timestamp bound, resending `stale` can never land.
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 20 * 60_000 });
  try {
    await removeFromChannels();
  } finally {
    vi.useRealTimers();
  }
  const [sent] = fixture.published;
  expect(fixture.published).toHaveLength(1);
  expect(sent?.id).not.toBe(stale?.event.id);
  expect(sent?.created_at).toBeGreaterThan(
    (stale?.event.created_at ?? 0) + 15 * 60,
  );
  expect(Object.values(fixture.channels).flat()).not.toContain(agent.pubkey);
  expect(instance.session.outbox?.snapshot()).toEqual([]);
});

it("waits for every channel removal before finishing, and leaves no outbox work", async () => {
  const [first, second] = ["first", "second"].map(
    (name) => `${name.padEnd(8, "x")}-channel`,
  );
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const attempts: string[] = [];
  const { fixture, instance, remove } = setup(
    viewer,
    {
      [first as string]: [agent.pubkey, viewer.pubkey],
      [second as string]: [agent.pubkey, viewer.pubkey],
    },
    ({ transport }) => {
      const writer = transport.writer;
      if (!writer) throw new Error("fixture writer missing");
      const publish = writer.publish.bind(writer);
      // The first channel refuses at once; the second fails only after release.
      writer.publish = (event, signal) => {
        const channel = event.tags.find(([name]) => name === "h")?.[1];
        if (event.kind === 9001 && channel) attempts.push(channel);
        if (event.kind === 9001 && channel === first)
          return Promise.reject<void>(
            new PublishRejected("restricted: first refused"),
          );
        if (event.kind === 9001 && channel === second)
          return held.then<void>(() => {
            throw new PublishRejected("restricted: second refused");
          });
        return publish(event, signal);
      };
    },
  );
  let finished = false;
  try {
    const removal = remove(undefined, release);
    void Promise.allSettled([removal]).then(() => {
      finished = true;
    });
    await expect.poll(() => fixture.deleted.size).toBe(1);
    // Both removals were attempted; the first has already been refused.
    await expect.poll(() => [...attempts].sort()).toEqual([first, second]);
    expect(finished).toBe(false);
    release();
    await removal;
  } finally {
    release();
  }
  expect(instance.session.outbox?.snapshot()).toEqual([]);
});

it("settles already enqueued channel removals when a later enqueue throws", async () => {
  const [first, second] = ["first", "second"].map(
    (name) => `${name.padEnd(8, "x")}-channel`,
  );
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { instance, remove } = setup(
    viewer,
    {
      [first as string]: [agent.pubkey, viewer.pubkey],
      [second as string]: [agent.pubkey, viewer.pubkey],
    },
    ({ transport }) => {
      const writer = transport.writer;
      if (!writer) throw new Error("fixture writer missing");
      const publish = writer.publish.bind(writer);
      writer.publish = (event, signal) => {
        // Unrelated filler operations fail and stay in the outbox.
        if (
          event.kind === 5 &&
          !event.tags.some(([, value]) => value === coordinate())
        )
          return Promise.reject<void>(new PublishRejected("filler"));
        // The one enqueued channel removal fails only after release.
        if (event.kind === 9001)
          return held.then<void>(() => {
            throw new PublishRejected("restricted: refused");
          });
        return publish(event, signal);
      };
    },
  );
  const outbox = instance.session.outbox;
  if (!outbox) throw new Error("fixture outbox missing");
  await outbox.ready();
  // Fill the outbox (256 operations) so it takes one channel removal, then
  // refuses the next.
  for (let index = 0; index < 255; index++)
    outbox.send({
      kind: 5,
      content: "",
      tags: [["a", `30177:${viewer.pubkey}:${index}`]],
    });
  await expect
    .poll(() =>
      outbox.snapshot().every(({ delivery }) => delivery === "failed"),
    )
    .toBe(true);
  const removals = () =>
    outbox.snapshot().filter(({ event }) => event.kind === 9001);
  let finished = false;
  try {
    const removal = remove(undefined, release);
    void Promise.allSettled([removal]).then(() => {
      finished = true;
    });
    // One removal is enqueued and still sending; the next enqueue threw.
    await expect
      .poll(() => removals().map(({ delivery }) => delivery))
      .toEqual(["sending"]);
    await expect.poll(() => outbox.snapshot().length).toBe(256);
    expect(finished).toBe(false);
    release();
    await removal;
  } finally {
    release();
  }
  expect(removals()).toEqual([]);
  expect(outbox.snapshot()).toHaveLength(255);
});

it("a cancelled removal signs and publishes nothing", async () => {
  const { fixture, remove } = setup();
  const controller = new AbortController();
  controller.abort();
  await expect(remove(controller.signal)).rejects.toBeDefined();
  expect(fixture.published).toEqual([]);
  expect(fixture.signedBy).toEqual([]);
});

it("publishes the owner's record of an agent with its runtime", async () => {
  const { fixture, instance } = setup();
  await publishAgentRecord(
    instance.session,
    {
      pubkey: agent.pubkey,
      name: "Agent",
      picture: "https://example.test/a.png",
      runtime: "example/echo",
    },
    new AbortController().signal,
  );
  const [listed] = fixture.published;
  expect(listed).toMatchObject({ kind: 30177, pubkey: viewer.pubkey });
  expect(JSON.parse(listed?.content ?? "")).toEqual({
    name: "Agent",
    picture: "https://example.test/a.png",
    parallelism: 1,
    respond_to: "owner-only",
  });
  expect(listed?.tags).toEqual([
    ["d", agent.pubkey],
    ["runtime", "example/echo"],
    ["client-id", expect.any(String)],
  ]);
  expect(instance.session.outbox?.snapshot()).toEqual([]);
});

it("keeps the settings and tags of the record it replaces", async () => {
  const { fixture, instance } = setup();
  const written = await publishAgentRecord(
    instance.session,
    {
      pubkey: agent.pubkey,
      name: "Renamed",
      runtime: "example/echo",
      prior: {
        content: {
          name: "Agent",
          picture: "https://example.test/old.png",
          parallelism: 3,
          respond_to: "anyone",
          persona_id: "p1",
        },
        tags: [
          ["d", agent.pubkey],
          ["runtime", "example/old"],
          ["a", "30175:owner:p1"],
          ["client-id", "old"],
        ],
      },
    },
    new AbortController().signal,
  );
  const [listed] = fixture.published;
  const content = {
    name: "Renamed",
    parallelism: 3,
    respond_to: "anyone",
    persona_id: "p1",
  };
  expect(JSON.parse(listed?.content ?? "")).toEqual(content);
  expect(listed?.tags).toEqual([
    ["d", agent.pubkey],
    ["runtime", "example/echo"],
    ["a", "30175:owner:p1"],
    ["client-id", expect.any(String)],
  ]);
  expect(written).toEqual({
    content,
    tags: [
      ["d", agent.pubkey],
      ["runtime", "example/echo"],
      ["a", "30175:owner:p1"],
    ],
  });
});

it("has the agent leave by itself a channel its owner isn't in, naming the channel when it can't", async () => {
  const shared = `${"a".repeat(8)}-channel`,
    foreign = `${"c".repeat(8)}-channel`;
  const { fixture, instance } = setup(viewer, {
    [shared]: [agent.pubkey, viewer.pubkey],
    [foreign]: [agent.pubkey],
  });
  const leave = vi.fn(async (id: string): Promise<void> => {
    throw new Error(`restricted: cannot remove the last owner of ${id}.`);
  });
  const removeFromChannels = () =>
    removeAgentFromChannels(
      instance.session,
      agent.pubkey,
      new AbortController().signal,
      leave,
    );
  await expect(removeFromChannels()).rejects.toThrow(
    `It couldn't leave #${"c".repeat(8)}: restricted: cannot remove the last owner of ${foreign}`,
  );
  leave.mockImplementation(async (id) => {
    fixture.channels[id] = (fixture.channels[id] ?? []).filter(
      (member) => member !== agent.pubkey,
    );
  });
  await removeFromChannels();
  expect(leave.mock.calls.map(([id]) => id)).toEqual([foreign, foreign]);
  expect(fixture.published.map((event) => event.tags[0])).toEqual([
    ["h", shared],
  ]);
  expect(Object.values(fixture.channels).flat()).not.toContain(agent.pubkey);
});

it("settles every leave it started before failing, handling each refusal as it starts", async () => {
  const shared = `${"a".repeat(8)}-channel`,
    fast = `${"c".repeat(8)}-channel`,
    slow = `${"d".repeat(8)}-channel`;
  const { instance } = setup(viewer, {
    [shared]: [agent.pubkey, viewer.pubkey],
    [fast]: [agent.pubkey],
    [slow]: [agent.pubkey],
  });
  const unhandled = vi.fn();
  process.on("unhandledRejection", unhandled);
  let finishSlow = () => {};
  let slowSettled = false;
  const leave = vi.fn((id: string) =>
    id === fast
      ? Promise.reject(new Error("restricted: cannot remove the last owner"))
      : new Promise<void>((resolve) => {
          finishSlow = () => {
            slowSettled = true;
            resolve();
          };
        }),
  );
  try {
    const removing = removeAgentFromChannels(
      instance.session,
      agent.pubkey,
      new AbortController().signal,
      leave,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    finishSlow();
    await expect(removing).rejects.toThrow(
      `It couldn't leave #${"c".repeat(8)}: restricted: cannot remove the last owner`,
    );
    expect(slowSettled).toBe(true);
    expect(unhandled).not.toHaveBeenCalled();
  } finally {
    process.off("unhandledRejection", unhandled);
  }
  // Cancelled while a leave runs, it still waits for that leave to settle.
  const cancelled = setup(viewer, { [slow]: [agent.pubkey] });
  const controller = new AbortController();
  let done = false;
  let finish = () => {};
  const pending = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finish = () => {
          done = true;
          resolve();
        };
      }),
  );
  const stopping = removeAgentFromChannels(
    cancelled.instance.session,
    agent.pubkey,
    controller.signal,
    pending,
  );
  await vi.waitFor(() => expect(pending).toHaveBeenCalledOnce());
  controller.abort();
  setTimeout(finish, 20);
  await expect(stopping).rejects.toThrow();
  expect(done).toBe(true);
});

it("drops an earlier Delete's unsent owner removal once the agent leaves that channel itself", async () => {
  const foreign = `${"c".repeat(8)}-channel`;
  const { fixture, instance } = setup(viewer, { [foreign]: [agent.pubkey] });
  fixture.removal.fail = new Error("restricted: not authorized");
  fixture.removal.failKind = 9001;
  await expect(
    removeAgentFromChannels(
      instance.session,
      agent.pubkey,
      new AbortController().signal,
    ),
  ).rejects.toThrow();
  expect(instance.session.outbox?.snapshot()).toHaveLength(1);
  await removeAgentFromChannels(
    instance.session,
    agent.pubkey,
    new AbortController().signal,
    async (id) => {
      fixture.channels[id] = [];
    },
  );
  expect(instance.session.outbox?.snapshot()).toEqual([]);
});

/** Channels by short name, with each member's role, and Delete as the agent's
 * owner runs it, signing with the agent's key where Delete does. */
function owned(rosters: Record<string, Record<string, string>>) {
  const channel = (name: string) => `${name.padEnd(8, "x")}-channel`;
  const { fixture, instance } = setup(
    viewer,
    Object.fromEntries(
      Object.entries(rosters).map(([name, roles]) => [
        channel(name),
        Object.keys(roles),
      ]),
    ),
  );
  for (const [name, roles] of Object.entries(rosters))
    fixture.channelRoles[channel(name)] = { ...roles };
  const makeOwner = vi.fn((id: string) =>
    fixture.makeOwnerAs(agent.pubkey, id, viewer.pubkey),
  );
  const remove = (signal = new AbortController().signal) =>
    removeAgentFromChannels(
      instance.session,
      agent.pubkey,
      signal,
      (id) => fixture.leaveAs(agent.pubkey, id),
      { owner: viewer.pubkey, publish: makeOwner },
    );
  return { fixture, instance, channel, makeOwner, remove };
}

it.each(["member", "admin"])(
  "hands a channel only the agent owns to its owner, a %s there, then removes it",
  async (role) => {
    const { fixture, instance, channel, makeOwner, remove } = owned({
      solely: { [agent.pubkey]: "owner", [viewer.pubkey]: role },
      plain: {
        [stranger.pubkey]: "owner",
        [agent.pubkey]: "bot",
        [viewer.pubkey]: "member",
      },
    });
    await remove();
    expect(makeOwner.mock.calls).toEqual([[channel("solely")]]);
    expect(fixture.channelRoles).toEqual({
      [channel("solely")]: { [viewer.pubkey]: "owner" },
      [channel("plain")]: {
        [stranger.pubkey]: "owner",
        [viewer.pubkey]: "member",
      },
    });
    expect(Object.values(fixture.channels).flat()).not.toContain(agent.pubkey);
    expect(instance.session.outbox?.snapshot()).toEqual([]);
  },
);

it("finishes on a retry when the handover worked but the removal failed", async () => {
  const { fixture, channel, makeOwner, remove } = owned({
    solely: { [agent.pubkey]: "owner", [viewer.pubkey]: "member" },
  });
  fixture.removal.fail = new PublishRejected("restricted: try later");
  fixture.removal.failKind = 9001;
  await expect(remove()).rejects.toThrow("try later");
  expect(fixture.channelRoles[channel("solely")]).toEqual({
    [agent.pubkey]: "owner",
    [viewer.pubkey]: "owner",
  });
  delete fixture.removal.fail;
  await remove();
  expect(makeOwner).toHaveBeenCalledOnce();
  expect(fixture.channels[channel("solely")]).toEqual([viewer.pubkey]);
});

it("goes on when the handover's answer was lost but the roster shows it", async () => {
  const { fixture, channel, makeOwner, remove } = owned({
    solely: { [agent.pubkey]: "owner", [viewer.pubkey]: "member" },
  });
  makeOwner.mockImplementationOnce(async (id) => {
    await fixture.makeOwnerAs(agent.pubkey, id, viewer.pubkey);
    throw new Error("The community did not answer");
  });
  await remove();
  expect(fixture.channels[channel("solely")]).toEqual([viewer.pubkey]);
});

it("has the agent leave a channel someone else owns too, without making its owner an owner", async () => {
  const { fixture, channel, makeOwner, remove } = owned({
    shared: {
      [agent.pubkey]: "owner",
      [stranger.pubkey]: "owner",
      [viewer.pubkey]: "member",
    },
  });
  await remove();
  expect(makeOwner).not.toHaveBeenCalled();
  expect(fixture.channelRoles[channel("shared")]).toEqual({
    [stranger.pubkey]: "owner",
    [viewer.pubkey]: "member",
  });
});

it.each([
  ["isn't in", {}],
  ["is only a guest in", { [viewer.pubkey]: "guest" }],
])(
  "never makes its owner an owner of a channel they %s, and names it",
  async (_, others) => {
    const { fixture, channel, makeOwner, remove } = owned({
      solely: { [agent.pubkey]: "owner", ...others },
    });
    await expect(remove()).rejects.toThrow("#solelyxx");
    expect(makeOwner).not.toHaveBeenCalled();
    expect(fixture.channels[channel("solely")]).toContain(agent.pubkey);
  },
);

it("names the channel and removes nothing when the handover is refused", async () => {
  const { fixture, makeOwner, remove } = owned({
    solely: { [agent.pubkey]: "owner", [viewer.pubkey]: "member" },
    plain: { [agent.pubkey]: "bot", [viewer.pubkey]: "member" },
  });
  makeOwner.mockRejectedValueOnce(new Error("restricted: refused"));
  await expect(remove()).rejects.toThrow(
    "It couldn't make you the owner of #solelyxx: restricted: refused",
  );
  expect(fixture.published).toEqual([]);
  await remove();
  expect(Object.values(fixture.channels).flat()).not.toContain(agent.pubkey);
});

it("waits for every handover it started when cancelled, and removes nothing", async () => {
  const { fixture, channel, makeOwner, remove } = owned({
    fast: { [agent.pubkey]: "owner", [viewer.pubkey]: "member" },
    slow: { [agent.pubkey]: "owner", [viewer.pubkey]: "member" },
  });
  const finish = new Map<string, () => void>();
  makeOwner.mockImplementation(
    (id) => new Promise<void>((resolve) => finish.set(id, resolve)),
  );
  const controller = new AbortController();
  let ended = false;
  const removing = remove(controller.signal).finally(() => {
    ended = true;
  });
  const outcome = expect(removing).rejects.toThrow();
  await vi.waitFor(() => expect(finish.size).toBe(2));
  controller.abort();
  finish.get(channel("fast"))?.();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(ended).toBe(false);
  finish.get(channel("slow"))?.();
  await outcome;
  expect(fixture.published).toEqual([]);
});

it.each(["dm", "system"])("changes no roles in a %s channel", async (type) => {
  const { fixture, channel, makeOwner, remove } = owned({
    solely: { [agent.pubkey]: "owner", [viewer.pubkey]: "member" },
  });
  fixture.channelTypes[channel("solely")] = type;
  await expect(remove()).rejects.toThrow("actor not authorized");
  expect(makeOwner).not.toHaveBeenCalled();
});
