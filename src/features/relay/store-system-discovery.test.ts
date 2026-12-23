import { cachedRoster } from "./testing";
import { describe, expect, it, vi } from "vitest";
import { RelayReadTooLarge } from "./errors";
import type { ReadFilter } from "./events";
import { tag, type RelayEvent } from "./events";
import type { HeadPersistence } from "./persistence";
import { createRelaySession } from "./session";
import {
  keypair,
  metadata,
  roster,
  type Scripted,
  scriptedTransport,
  signed,
} from "./testing";

const relay = keypair(),
  viewer = keypair();
const system = "33333333-3333-4333-8333-333333333333",
  other = "22222222-2222-4222-8222-222222222222";
const systemRoster = (created_at = 1_700_000_000, id = system): RelayEvent =>
  signed(relay, {
    kind: 39002,
    content: "",
    created_at,
    tags: [
      ["d", id],
      ["t", "system"],
      ["p", viewer.pubkey],
    ],
  });
const systemTags = [["private"], ["hidden"], ["t", "system"], ["t", "for-you"]];
const systemMetadata = metadata(
  relay,
  system,
  "For You records",
  undefined,
  systemTags,
);

/** One NIP-CL full pass: system rosters, the `#p` roster read, then names. */
async function pass(
  owner: ReturnType<typeof createRelaySession>,
  wire: ReturnType<typeof scriptedTransport>,
  systemRosters: readonly RelayEvent[],
) {
  await vi.waitFor(() => expect(wire.pending).toHaveLength(1));
  const systemRead = wire.next();
  expect(systemRead.filters).toEqual([
    expect.objectContaining({
      kinds: [39002],
      "#p": [viewer.pubkey],
      "#t": ["system"],
    }),
  ]);
  systemRead.respond([...systemRosters]);
  await vi.waitFor(() => expect(wire.pending).toHaveLength(1));
  const rosterRead = wire.next();
  expect(rosterRead.filters[0]).not.toHaveProperty("#t");
  rosterRead.respond([roster(relay, other, [viewer.pubkey])]);
  // Names for any channel this pass found without them, until it verifies.
  await vi.waitFor(() => {
    for (const request of wire.pending.splice(0))
      request.respond(
        (request.filters[0]?.["#d"] ?? []).map((id) =>
          id === system
            ? systemMetadata
            : metadata(relay, id, "Existing", undefined, [["public"]]),
        ),
      );
    expect(owner.session.live.snapshot().roster.state).toBe("verified");
  });
}

/** The system and group opt-in reads a pass with groups starts together. */
async function optInReads(wire: ReturnType<typeof scriptedTransport>) {
  const isOptIn = (entry: Scripted) =>
    ["system", "group"].includes(entry.filters[0]?.["#t"]?.[0] ?? "");
  await vi.waitFor(() =>
    expect(wire.pending.filter((entry) => isOptIn(entry))).toHaveLength(2),
  );
  const reads = wire.pending.filter((entry) => isOptIn(entry));
  for (const read of reads) wire.pending.splice(wire.pending.indexOf(read), 1);
  const byType = (type: string) => {
    const read = reads.find((entry) => entry.filters[0]?.["#t"]?.[0] === type);
    if (!read) throw new Error(`No ${type} read`);
    return read;
  };
  return { systemRead: byType("system"), groupRead: byType("group") };
}

it("loses a system channel when a later full pass no longer lists the viewer", async () => {
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
  const owner = createRelaySession({
    ...wire.transport,
    channelIdentity: true,
  });
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await pass(owner, wire, [systemRoster()]);
    expect(channels.get?.(system)).toMatchObject({ channelType: "system" });
    expect(channels.list().channels.map((channel) => channel.id)).toEqual([
      other,
    ]);
    // The owner removed the viewer: the system read no longer returns it.
    channels.refreshList?.();
    await pass(owner, wire, []);
    await vi.waitFor(() => expect(channels.get?.(system)).toBeUndefined());
    expect(channels.list().channels.map((channel) => channel.id)).toEqual([
      other,
    ]);
  } finally {
    owner.dispose();
  }
});

it("clears a restored system channel the first full pass does not return", async () => {
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
  const persistence: HeadPersistence = {
    read: async () => [],
    roster: cachedRoster(relay.pubkey, [systemRoster(), systemMetadata]),
    writeStartup: async () => {},
    write: async () => {},
    remove: async () => {},
    retain: async () => {},
    clear: async () => {},
    close: () => {},
  };
  const owner = createRelaySession(
    { ...wire.transport, channelIdentity: true },
    { persistence, prepared: true },
  );
  const channels = owner.session.channels;
  try {
    await owner.restore();
    expect(channels.get?.(system)).toMatchObject({
      channelType: "system",
      cached: true,
    });
    channels.ensureList();
    await pass(owner, wire, []);
    await vi.waitFor(() => expect(channels.get?.(system)).toBeUndefined());
  } finally {
    owner.dispose();
  }
});

it("keeps a restored system channel the first full pass returns", async () => {
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
  const persistence: HeadPersistence = {
    read: async () => [],
    roster: cachedRoster(relay.pubkey, [systemRoster(), systemMetadata]),
    writeStartup: async () => {},
    write: async () => {},
    remove: async () => {},
    retain: async () => {},
    clear: async () => {},
    close: () => {},
  };
  const owner = createRelaySession(
    { ...wire.transport, channelIdentity: true },
    { persistence, prepared: true },
  );
  const channels = owner.session.channels;
  try {
    await owner.restore();
    channels.ensureList();
    await pass(owner, wire, [systemRoster()]);
    expect(channels.get?.(system)).toMatchObject({ channelType: "system" });
    expect(channels.get?.(system)?.cached).toBeUndefined();
    expect(channels.list().channels.map((channel) => channel.id)).toEqual([
      other,
    ]);
  } finally {
    owner.dispose();
  }
});

it("confirms a scan-start system membership that moved ahead of a paged system cursor", async () => {
  // More than one page of system rosters, all newer than the retained one.
  const page = Array.from({ length: 500 }, (_, i) =>
    systemRoster(
      1_700_000_100 + i,
      `44444444-4444-4444-8444-${String(i).padStart(12, "0")}`,
    ),
  ).sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id));
  // Sign every name up front: answering the name reads stays cheap.
  const names = new Map<string, RelayEvent>([
    [system, systemMetadata],
    [other, metadata(relay, other, "Existing", undefined, [["public"]])],
  ]);
  for (const event of page) {
    const id = tag(event, "d");
    if (id) names.set(id, metadata(relay, id, "System", undefined, systemTags));
  }
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
  const persistence: HeadPersistence = {
    read: async () => [],
    roster: cachedRoster(relay.pubkey, [systemRoster(), systemMetadata]),
    writeStartup: async () => {},
    write: async () => {},
    remove: async () => {},
    retain: async () => {},
    clear: async () => {},
    close: () => {},
  };
  const owner = createRelaySession(
    { ...wire.transport, channelIdentity: true },
    { persistence, prepared: true },
  );
  const channels = owner.session.channels;
  try {
    await owner.restore();
    channels.ensureList();
    await vi.waitFor(() => expect(wire.pending).toHaveLength(1));
    const first = wire.next();
    expect(first.filters[0]).toMatchObject({ "#t": ["system"] });
    first.respond(page);
    await vi.waitFor(() => expect(wire.pending).toHaveLength(1));
    const second = wire.next();
    const last = page.at(-1);
    expect(second.filters[0]).toMatchObject({
      "#t": ["system"],
      until: last?.created_at,
      before_id: last?.id,
    });
    // Someone joined between the reads: the retained channel's roster is now
    // newer than the cursor, so neither system page returns it.
    second.respond([]);
    await vi.waitFor(() => expect(wire.pending).toHaveLength(1));
    const ordinary = wire.next();
    expect(ordinary.filters[0]).not.toHaveProperty("#t");
    ordinary.respond([roster(relay, other, [viewer.pubkey])]);
    // The omission check reads the missing membership fresh by `#d`.
    await vi.waitFor(() => expect(wire.pending).toHaveLength(1));
    const confirm = wire.next();
    expect(confirm.filters).toEqual([
      {
        kinds: [39002],
        authors: [relay.pubkey],
        "#d": [system],
        "#p": [viewer.pubkey],
        limit: 2,
      },
    ]);
    confirm.respond([systemRoster(1_700_001_000)]);
    await vi.waitFor(() => {
      for (const request of wire.pending.splice(0))
        request.respond(
          (request.filters[0]?.["#d"] ?? []).flatMap((id) => {
            const event = names.get(id);
            return event ? [event] : [];
          }),
        );
      expect(owner.session.live.snapshot().roster.state).toBe("verified");
    });
    expect(channels.get?.(system)).toMatchObject({ channelType: "system" });
    expect(channels.get?.(system)?.cached).toBeUndefined();
  } finally {
    owner.dispose();
  }
});

it("keeps a confirmed system channel's saved history when a full pass completes", async () => {
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
  const retained: string[][] = [];
  const removed: string[] = [];
  const persistence: HeadPersistence = {
    read: async () => [],
    writeStartup: async () => {},
    write: async () => {},
    remove: async (id) => {
      removed.push(id);
    },
    retain: async (ids) => {
      retained.push([...ids].sort());
    },
    clear: async () => {},
    close: () => {},
  };
  const owner = createRelaySession(
    { ...wire.transport, channelIdentity: true },
    { persistence, prepared: true },
  );
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await pass(owner, wire, [systemRoster()]);
    expect(channels.get?.(system)).toMatchObject({ channelType: "system" });
    // The list hides the system channel, but the device keeps its history.
    expect(retained.at(-1)).toEqual([other, system].sort());
    expect(removed).not.toContain(system);
  } finally {
    owner.dispose();
  }
});

it("keeps a group the viewer is in readable across full passes, never listed", async () => {
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
  const owner = createRelaySession({
    ...wire.transport,
    channelIdentity: true,
    groups: true,
  });
  const channels = owner.session.channels;
  const group = "44444444-4444-4444-8444-444444444444";
  const groupRoster = signed(relay, {
    kind: 39002,
    content: "",
    tags: [
      ["d", group],
      ["t", "group"],
      ["p", viewer.pubkey, "", "member"],
    ],
  });
  const groupMetadata = metadata(relay, group, "Release captains", undefined, [
    ["public"],
    ["restricted"],
    ["admin_adds"],
    ["t", "group"],
  ]);
  // Like system channels, the relay leaves groups out of the `#p` read, so a
  // pass asks for them by type too, beside the system read.
  async function groupPass(groupRosters: readonly RelayEvent[]) {
    const { systemRead, groupRead } = await optInReads(wire);
    expect(groupRead.filters).toEqual([
      expect.objectContaining({
        kinds: [39002],
        "#p": [viewer.pubkey],
        "#t": ["group"],
      }),
    ]);
    groupRead.respond([...groupRosters]);
    systemRead.respond([]);
    await vi.waitFor(() => expect(wire.pending).toHaveLength(1));
    const rosterRead = wire.next();
    expect(rosterRead.filters[0]).not.toHaveProperty("#t");
    rosterRead.respond([roster(relay, other, [viewer.pubkey])]);
    await vi.waitFor(() => {
      for (const request of wire.pending.splice(0))
        request.respond(
          (request.filters[0]?.["#d"] ?? []).map((id) =>
            id === group
              ? groupMetadata
              : metadata(relay, id, "Existing", undefined, [["public"]]),
          ),
        );
      expect(owner.session.live.snapshot().roster.state).toBe("verified");
    });
  }
  try {
    channels.ensureList();
    await groupPass([groupRoster]);
    expect(channels.get?.(group)).toMatchObject({
      channelType: "group",
      name: "Release captains",
    });
    expect(channels.list().channels.map((channel) => channel.id)).toEqual([
      other,
    ]);
    channels.refreshList?.();
    await groupPass([groupRoster]);
    expect(channels.get?.(group)).toMatchObject({ channelType: "group" });
    expect(channels.list().channels.map((channel) => channel.id)).toEqual([
      other,
    ]);
  } finally {
    owner.dispose();
  }
});

it("readies the channel list while the group read is held, keeps held groups, and applies late groups on their own", async () => {
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
  const owner = createRelaySession({
    ...wire.transport,
    channelIdentity: true,
    groups: true,
  });
  const channels = owner.session.channels;
  const group = "55555555-5555-4555-8555-555555555555";
  const groupRoster = signed(relay, {
    kind: 39002,
    content: "",
    tags: [
      ["d", group],
      ["t", "group"],
      ["p", viewer.pubkey, "", "member"],
    ],
  });
  const groupMetadata = metadata(relay, group, "Release captains", undefined, [
    ["public"],
    ["restricted"],
    ["admin_adds"],
    ["t", "group"],
  ]);
  const answer = (request: (typeof wire.pending)[number]) =>
    request.respond(
      request.filters.flatMap((filter) =>
        filter["#t"]?.[0] === "group"
          ? [groupRoster]
          : (filter["#d"] ?? []).flatMap((id) =>
              filter.kinds?.includes(39000)
                ? [
                    id === group
                      ? groupMetadata
                      : metadata(relay, id, "Existing", undefined, [
                          ["public"],
                        ]),
                  ]
                : filter.kinds?.includes(39002) && id === group
                  ? [groupRoster]
                  : [],
            ),
      ),
    );
  /** A pass whose group read is held: the list verifies without it. */
  async function heldPass() {
    const { systemRead, groupRead } = await optInReads(wire);
    const held = [groupRead];
    systemRead.respond([]);
    await vi.waitFor(() => expect(wire.pending).toHaveLength(1));
    const rosterRead = wire.next();
    expect(rosterRead.filters[0]).not.toHaveProperty("#t");
    rosterRead.respond([roster(relay, other, [viewer.pubkey])]);
    await vi.waitFor(() => {
      for (const request of wire.pending.splice(0))
        if (request.filters[0]?.["#t"]?.[0] === "group") held.push(request);
        else answer(request);
      expect(owner.session.live.snapshot().roster.state).toBe("verified");
    });
    expect(channels.list().status).toBe("ready");
    // The group read still in flight: the pass's own revocation can retire
    // the first one, and then it is asked once more.
    await vi.waitFor(() => {
      for (const request of wire.pending.splice(0))
        if (request.filters[0]?.["#t"]?.[0] === "group") held.push(request);
        else answer(request);
      expect(held.some((request) => !request.signal?.aborted)).toBe(true);
    });
    const live = [...held]
      .reverse()
      .find((request) => !request.signal?.aborted);
    if (!live) throw new Error("No group read in flight");
    return live;
  }
  try {
    channels.ensureList();
    const late = await heldPass();
    expect(channels.get?.(group)).toBeUndefined();
    // The group rosters come back after the list is ready: applied, and the
    // group read by id, on their own.
    late.respond([groupRoster]);
    await vi.waitFor(() => {
      for (const request of wire.pending.splice(0)) answer(request);
      expect(channels.get?.(group)).toMatchObject({
        channelType: "group",
        name: "Release captains",
      });
    });
    // A later pass whose group read never comes back proves no group lost.
    channels.refreshList?.();
    const held = await heldPass();
    expect(channels.get?.(group)).toMatchObject({ channelType: "group" });
    held.fail(new Error("stalled"));
    await Promise.resolve();
    expect(channels.get?.(group)).toMatchObject({ channelType: "group" });
  } finally {
    owner.dispose();
  }
});

it("keeps a failed channel list's error when the group scan it didn't wait for comes back", async () => {
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
  const owner = createRelaySession({
    ...wire.transport,
    channelIdentity: true,
    groups: true,
  });
  const channels = owner.session.channels;
  const group = "66666666-6666-4666-8666-666666666666";
  const groupRoster = signed(relay, {
    kind: 39002,
    content: "",
    tags: [
      ["d", group],
      ["t", "group"],
      ["p", viewer.pubkey, "", "member"],
    ],
  });
  try {
    channels.ensureList();
    const { systemRead, groupRead } = await optInReads(wire);
    const held = [groupRead];
    systemRead.respond([]);
    await vi.waitFor(() => expect(wire.pending).toHaveLength(1));
    wire.next().respond([roster(relay, other, [viewer.pubkey])]);
    // The pass's channel metadata read fails while the group read is out.
    await vi.waitFor(() => {
      for (const request of wire.pending.splice(0))
        if (request.filters[0]?.["#t"]?.[0] === "group") held.push(request);
        else request.fail(new Error("Metadata read failed"));
      expect(channels.list().status).toBe("error");
    });
    const error = channels.list().error;
    // The scan coming back applies its groups as an exact lookup would:
    // the failed list keeps its error and retry.
    for (const request of held)
      if (!request.signal?.aborted) request.respond([groupRoster]);
    await vi.waitFor(() => {
      for (const request of wire.pending.splice(0))
        request.respond(
          request.filters.flatMap((filter) =>
            filter.kinds?.includes(39000)
              ? [
                  metadata(relay, group, "Release captains", undefined, [
                    ["public"],
                    ["t", "group"],
                  ]),
                ]
              : [groupRoster],
          ),
        );
      expect(channels.get?.(group)).toMatchObject({ channelType: "group" });
    });
    expect(channels.list()).toMatchObject({ status: "error", error });
  } finally {
    owner.dispose();
  }
});

describe("a group scan the list didn't wait for", () => {
  const groupA = "77777777-7777-4777-8777-777777777777";
  const groupB = "88888888-8888-4888-8888-888888888888";
  const groupRoster = (id: string) =>
    signed(relay, {
      kind: 39002,
      content: "",
      tags: [
        ["d", id],
        ["t", "group"],
        ["p", viewer.pubkey, "", "member"],
      ],
    });
  const groupMetadata = (id: string) =>
    metadata(relay, id, `Group ${id.slice(0, 4)}`, undefined, [
      ["public"],
      ["restricted"],
      ["admin_adds"],
      ["t", "group"],
    ]);
  const isGroupScan = (request: { filters: readonly ReadFilter[] }) =>
    request.filters[0]?.["#t"]?.[0] === "group";
  /** Answers every read but the group scan: names for any channel, rosters
   * from `rosters` for an exact read. */
  function answerer(rosters: () => readonly RelayEvent[]) {
    return (request: Scripted) =>
      request.respond(
        request.filters.flatMap((filter) =>
          (filter["#d"] ?? []).flatMap((id) =>
            filter.kinds?.includes(39000)
              ? [
                  id === groupA || id === groupB
                    ? groupMetadata(id)
                    : metadata(relay, id, "Existing", undefined, [["public"]]),
                ]
              : filter.kinds?.includes(39002)
                ? rosters().filter((event) => tag(event, "d") === id)
                : [],
          ),
        ),
      );
  }
  function setup() {
    const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
    const owner = createRelaySession({
      ...wire.transport,
      channelIdentity: true,
      groups: true,
    });
    return { wire, owner, channels: owner.session.channels };
  }
  /** One pass whose group scan answers `groups` before the roster read. */
  async function fullPass(
    wire: ReturnType<typeof scriptedTransport>,
    owner: ReturnType<typeof setup>["owner"],
    groups: readonly RelayEvent[],
  ) {
    const channels = owner.session.channels;
    const { systemRead, groupRead } = await optInReads(wire);
    groupRead.respond([...groups]);
    systemRead.respond([]);
    await vi.waitFor(() => expect(wire.pending).toHaveLength(1));
    wire.next().respond([roster(relay, other, [viewer.pubkey])]);
    const answer = answerer(() => groups);
    await vi.waitFor(() => {
      for (const request of wire.pending.splice(0)) answer(request);
      expect(owner.session.live.snapshot().roster.state).toBe("verified");
      expect(channels.list().status).toBe("ready");
    });
  }
  /** A pass whose group scan is held: the list and its roster verify
   * without it. Returns the scan read still in flight. */
  async function heldPass(wire: ReturnType<typeof scriptedTransport>) {
    const { systemRead, groupRead } = await optInReads(wire);
    const held = [groupRead];
    systemRead.respond([]);
    await vi.waitFor(() => expect(wire.pending).toHaveLength(1));
    wire.next().respond([roster(relay, other, [viewer.pubkey])]);
    const answer = answerer(() => []);
    await vi.waitFor(() => {
      for (const request of wire.pending.splice(0))
        if (isGroupScan(request)) held.push(request);
        else answer(request);
      expect(held.some((request) => !request.signal?.aborted)).toBe(true);
    });
    const live = [...held]
      .reverse()
      .find((request) => !request.signal?.aborted);
    if (!live) throw new Error("No group read in flight");
    return live;
  }

  it("loses a group a successful empty scan omits, keeping the list's status", async () => {
    const { wire, owner, channels } = setup();
    try {
      channels.ensureList();
      const original = groupRoster(groupA);
      await fullPass(wire, owner, [original]);
      expect(channels.get?.(groupA)?.viewerRole).toBe("member");
      // The viewer missed the live update removing them from their last group.
      channels.refreshList?.();
      const late = await heldPass(wire);
      const answer = answerer(() => []);
      await vi.waitFor(() => {
        for (const request of wire.pending.splice(0)) answer(request);
        expect(owner.session.live.snapshot().roster.state).toBe("verified");
      });
      expect(channels.list().status).toBe("ready");
      expect(channels.get?.(groupA)?.viewerRole).toBe("member");
      late.respond([]);
      await vi.waitFor(() =>
        expect(channels.get?.(groupA)?.viewerRole).toBeUndefined(),
      );
      expect(channels.list().status).toBe("ready");
      // The scan's omissions are scoped to the groups it held: the ordinary
      // channel it never lists stays.
      expect(channels.list().channels.map((channel) => channel.id)).toContain(
        other,
      );
      // That omission was a lagging replica's: a later late scan returning
      // the same signed roster restores the membership.
      channels.refreshList?.();
      const again = await heldPass(wire);
      await vi.waitFor(() => {
        for (const request of wire.pending.splice(0)) answer(request);
        expect(owner.session.live.snapshot().roster.state).toBe("verified");
      });
      again.respond([original]);
      await vi.waitFor(() =>
        expect(channels.get?.(groupA)?.viewerRole).toBe("member"),
      );
    } finally {
      owner.dispose();
    }
  });

  it("stops counting an omitted group as the viewer's for mentions, but keeps one a failed scan held", async () => {
    const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
    const owner = createRelaySession({
      ...wire.transport,
      channelIdentity: true,
      groups: true,
      mentionableGroups: true,
    });
    const channels = owner.session.channels;
    // What unread's `inMentionedGroup` reads: a `g` tag mentions the viewer
    // only for a group they've joined.
    const joined = () => !!channels.get?.(groupA)?.viewerMembership?.joined;
    const answer = answerer(() => []);
    try {
      channels.ensureList();
      await fullPass(wire, owner, [groupRoster(groupA)]);
      expect(joined()).toBe(true);
      expect(channels.viewerGroups?.()).toContain(groupA);
      // A held refresh whose scan fails proves nothing: still theirs.
      channels.refreshList?.();
      const failing = await heldPass(wire);
      await vi.waitFor(() => {
        for (const request of wire.pending.splice(0)) answer(request);
        expect(owner.session.live.snapshot().roster.state).toBe("verified");
      });
      failing.fail(new Error("Group scan failed"));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(joined()).toBe(true);
      // The viewer missed their removal: a held refresh's successful scan
      // omits the group, so a later post tagging only it mentions no one.
      channels.refreshList?.();
      const late = await heldPass(wire);
      await vi.waitFor(() => {
        for (const request of wire.pending.splice(0)) answer(request);
        expect(owner.session.live.snapshot().roster.state).toBe("verified");
      });
      late.respond([]);
      await vi.waitFor(() => expect(joined()).toBe(false));
      expect(channels.viewerGroups?.()).not.toContain(groupA);
    } finally {
      owner.dispose();
    }
  });

  it("confirms a group a paged late scan omits before losing it", async () => {
    const { wire, owner, channels } = setup();
    try {
      channels.ensureList();
      await fullPass(wire, owner, [groupRoster(groupA), groupRoster(groupB)]);
      expect(channels.get?.(groupA)?.viewerRole).toBe("member");
      channels.refreshList?.();
      const late = await heldPass(wire);
      // Too large at every limit down to one roster a page, so it pages.
      let read = late;
      while ((read.filters[0]?.limit ?? 0) > 1) {
        read.fail(new RelayReadTooLarge());
        await vi.waitFor(() =>
          expect(wire.pending.some((request) => isGroupScan(request))).toBe(
            true,
          ),
        );
        const next = wire.pending.findIndex((request) => isGroupScan(request));
        read = wire.pending.splice(next, 1)[0] as Scripted;
      }
      read.respond([groupRoster(groupB)]);
      await vi.waitFor(() =>
        expect(wire.pending.some((request) => isGroupScan(request))).toBe(true),
      );
      const last = wire.pending.findIndex((request) => isGroupScan(request));
      (wire.pending.splice(last, 1)[0] as Scripted).respond([]);
      // The omitted group is read by id first: it still lists the viewer.
      const confirm = answerer(() => [groupRoster(groupA)]);
      let confirmed = false;
      await vi.waitFor(() => {
        for (const request of wire.pending.splice(0)) {
          if (
            request.filters.some(
              (filter) =>
                filter.kinds?.includes(39002) && filter["#d"]?.includes(groupA),
            )
          )
            confirmed = true;
          confirm(request);
        }
        expect(confirmed).toBe(true);
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(channels.get?.(groupA)?.viewerRole).toBe("member");
      expect(channels.get?.(groupB)?.viewerRole).toBe("member");
    } finally {
      owner.dispose();
    }
  });

  it("starts a refresh at once while a group scan is stalled, with its own group read", async () => {
    const { wire, owner, channels } = setup();
    try {
      channels.ensureList();
      await fullPass(wire, owner, [groupRoster(groupA)]);
      channels.refreshList?.();
      const stalled = await heldPass(wire);
      const answer = answerer(() => []);
      await vi.waitFor(() => {
        for (const request of wire.pending.splice(0)) answer(request);
        expect(owner.session.live.snapshot().roster.state).toBe("verified");
      });
      // The pass didn't wait on its group scan, so a refresh starts now, and
      // reads its groups itself rather than joining the older request.
      channels.refreshList?.();
      const newer = await heldPass(wire);
      expect(newer).not.toBe(stalled);
      expect(stalled.signal?.aborted).toBe(false);
      await vi.waitFor(() => {
        for (const request of wire.pending.splice(0)) answer(request);
        expect(owner.session.live.snapshot().roster.state).toBe("verified");
      });
      // The older scan's stale omission comes back first: superseded, it
      // drops nothing; the newer scan's answer keeps the grant.
      stalled.respond([]);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(channels.get?.(groupA)?.viewerRole).toBe("member");
      newer.respond([groupRoster(groupA)]);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(channels.get?.(groupA)?.viewerRole).toBe("member");
    } finally {
      owner.dispose();
    }
  });
});
