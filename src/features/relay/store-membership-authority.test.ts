import { assert, expect, it, vi } from "vitest";
import type { LiveCallbacks } from "./live";
import type { ReadFilter, RelayEvent } from "./events";
import type { HeadPersistence, SavedHead } from "./persistence";
import { mergeEvents } from "./channel-roster-persistence";
import type { OutgoingEvent } from "./outbox";
import { matchesEvent } from "./projection";
import { createRelaySession } from "./session";
import {
  bounds,
  cachedRoster,
  flush,
  keypair,
  message,
  metadata,
  scriptedTransport,
  signed,
  writableRoster,
} from "./testing";

const relay = keypair(),
  viewer = keypair(),
  authority = keypair(),
  stranger = keypair();
const channel = "44444444-4444-4444-8444-444444444444";
const decided = metadata(relay, channel, "decided", undefined, [
  ["private"],
  ["t", "stream"],
  ["membership_authority", authority.pubkey],
]);
const list: RelayEvent = signed(authority, {
  kind: 39002,
  content: "",
  created_at: 1_700_000_100,
  tags: [
    ["d", channel],
    ["t", "stream"],
    ["P", authority.pubkey],
    ["valid_until", "1700003700"],
    ["p", authority.pubkey, "", "owner"],
    ["p", viewer.pubkey, "", "member"],
  ],
});

/** The channel's saved history: a message and the bounds of its head page. */
const history = [
  message(authority, channel, "saved history", 1_700_000_050),
  bounds(relay, channel, "head", { has_more: false, next_cursor: null }),
];

/** Saved history and media, to see what a revocation deletes. */
function savedState(seed: readonly RelayEvent[] = []) {
  const saved = writableRoster(relay.pubkey, seed);
  const persistence = {
    read: async () => [
      {
        channelId: channel,
        savedAt: Date.now(),
        events: [...history],
        profiles: [],
      },
    ],
    roster: saved,
    writeStartup: async () => {},
    write: async () => {},
    remove: vi.fn(async () => {}),
    retain: vi.fn(async (_ids: readonly string[]) => {}),
    clear: async () => {},
    close: () => {},
  } satisfies HeadPersistence;
  return {
    persistence,
    saved,
    channelMedia: {
      forget: vi.fn(async () => {}),
      retain: vi.fn(async (_ids: readonly string[]) => {}),
    },
  };
}

it("lists a channel whose authority signs its roster", async () => {
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
  const owner = createRelaySession({
    ...wire.transport,
    membershipAuthority: true,
  });
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(wire.pending).toHaveLength(1));
    wire.next().respond([list]);
    // The roster names no relay-known channel yet: its metadata is read next.
    await vi.waitFor(() => {
      for (const request of wire.pending.splice(0))
        request.respond(
          request.filters[0]?.["#d"]?.includes(channel) ? [decided] : [],
        );
      expect(owner.session.live.snapshot().roster.state).toBe("verified");
    });
    expect(channels.list().channels).toEqual([
      expect.objectContaining({
        id: channel,
        name: "decided",
        viewerRole: "member",
        membershipAuthority: authority.pubkey,
      }),
    ]);
  } finally {
    owner.dispose();
  }
});

it("restores a saved channel whose authority signs its roster", async () => {
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
  const persistence: HeadPersistence = {
    read: async () => [],
    roster: cachedRoster(relay.pubkey, [list, decided]),
    writeStartup: async () => {},
    write: async () => {},
    remove: async () => {},
    retain: async () => {},
    clear: async () => {},
    close: () => {},
  };
  const owner = createRelaySession(
    { ...wire.transport, membershipAuthority: true },
    { persistence, prepared: true },
  );
  try {
    await owner.restore();
    expect(owner.session.channels.get?.(channel)).toMatchObject({
      cached: true,
      membershipAuthority: authority.pubkey,
    });
  } finally {
    owner.dispose();
  }
});

it("checks writes and mentions against the authority's roster", async () => {
  const events = [list, decided];
  const publish = vi.fn(async () => {});
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      membershipAuthority: true,
      media: () => undefined,
      query: async (filters) =>
        filters.flatMap((filter) =>
          events
            .filter((event) => matchesEvent(event, filter))
            .slice(0, filter.limit),
        ),
      writer: {
        kinds: [9, 9007],
        sign: async (template) => signed(viewer, template),
        publish,
      },
    },
    { outboxStorage: { load: () => [], save: () => {} } },
  );
  try {
    owner.session.channels.ensureList();
    await vi.waitFor(() =>
      expect(owner.session.channels.list().status).toBe("ready"),
    );
    await expect(
      owner.session.channelWrites.refreshMembership(channel),
    ).resolves.toMatchObject({ id: channel });
    // A mention is checked against a fresh roster before it is sent.
    owner.session.outbox?.send({
      kind: 9,
      content: "hello",
      tags: [
        ["h", channel],
        ["p", authority.pubkey],
      ],
    });
    await vi.waitFor(() =>
      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 9, content: "hello" }),
        expect.anything(),
      ),
    );
  } finally {
    owner.dispose();
  }
});

it("saves a newer saved roster over an older incoming one, whoever signed it", () => {
  const older: RelayEvent = signed(authority, {
    kind: 39002,
    content: "",
    created_at: 1_700_000_050,
    tags: list.tags,
  });
  // The next authority's list, saved by a window that followed the handoff.
  const successor: RelayEvent = signed(keypair(), {
    kind: 39002,
    content: "",
    created_at: 1_700_000_200,
    tags: list.tags,
  });
  const saved = (events: RelayEvent[]) => ({
    scope: "scope",
    channelId: channel,
    events,
  });
  expect(
    mergeEvents(
      [older, decided],
      saved([list, decided]) as never,
      relay.pubkey,
    ),
  ).toEqual([list, decided]);
  expect(
    mergeEvents(
      [list, decided],
      saved([successor, decided]) as never,
      relay.pubkey,
    ),
  ).toEqual([successor, decided]);
});

it("counts an unjoined directory channel's members from its authority's roster", async () => {
  const open = "55555555-5555-4555-8555-555555555555";
  const browsed = metadata(relay, open, "browsed", undefined, [
    ["t", "stream"],
    ["membership_authority", authority.pubkey],
  ]);
  const roster = (signer: ReturnType<typeof keypair>, members: number) =>
    signed(signer, {
      kind: 39002,
      content: "",
      created_at: 1_700_000_100,
      tags: [
        ["d", open],
        ["t", "stream"],
        ...Array.from({ length: members }, () => [
          "p",
          keypair().pubkey,
          "",
          "member",
        ]),
      ],
    });
  const events = [browsed, roster(authority, 3), roster(relay, 7)];
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    membershipAuthority: true,
    media: () => undefined,
    query: async (filters) =>
      filters.flatMap((filter) =>
        events
          .filter((event) => matchesEvent(event, filter))
          .slice(0, filter.limit),
      ),
  });
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(channels.list().status).toBe("ready"));
    await channels.readDirectory?.();
    // Only the authority's list counts, never the relay's.
    expect((await channels.readMemberCounts?.([open]))?.counts).toEqual(
      new Map([[open, 3]]),
    );
  } finally {
    owner.dispose();
  }
});

it("keeps a failed send while its authority channel's metadata is still to come", async () => {
  const stranded: OutgoingEvent = {
    event: message(viewer, channel, "Never sent", 1_700_000_000),
    delivery: "failed",
    error: "restricted: slow down",
  };
  let records: readonly OutgoingEvent[] = [stranded];
  let release!: () => void;
  const metadataGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const events = [list, decided];
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      membershipAuthority: true,
      media: () => undefined,
      query: async (filters) => {
        if (filters.some((filter) => filter.kinds?.includes(39000)))
          await metadataGate;
        return filters.flatMap((filter) =>
          events
            .filter((event) => matchesEvent(event, filter))
            .slice(0, filter.limit),
        );
      },
      writer: {
        kinds: [9, 9007],
        sign: async (template) => signed(viewer, template),
        publish: async () => {},
      },
    },
    {
      outboxStorage: {
        load: () => records,
        save: (next) => {
          records = structuredClone(next);
        },
      },
    },
  );
  try {
    owner.session.channels.ensureList();
    // The roster is complete and its list held; the metadata that names the
    // list's signer has not arrived, so the writer cannot confirm removal.
    await vi.waitFor(() =>
      expect(owner.session.live.snapshot().roster.state).toBe("pending"),
    );
    for (let tick = 0; tick < 10; tick++) await flush();
    expect(owner.session.channels.list().channels).toEqual([]);
    expect(records).toHaveLength(1);
    release();
    await vi.waitFor(() =>
      expect(owner.session.channels.list().channels).toHaveLength(1),
    );
    expect(owner.session.outbox?.snapshot()).toMatchObject([
      { delivery: "failed" },
    ]);
    expect(records).toHaveLength(1);
  } finally {
    owner.dispose();
  }
});

it("drops a grant when the only list a scan returns is signed by another key", async () => {
  let events: RelayEvent[] = [decided, list];
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    membershipAuthority: true,
    media: () => undefined,
    query: async (filters) =>
      filters.flatMap((filter) =>
        events
          .filter((event) => matchesEvent(event, filter))
          .slice(0, filter.limit),
      ),
  });
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(channels.list().channels).toHaveLength(1));
    // The authority took the viewer off its list. Another key's list still
    // names them, but discovery rejects it: it is no one's roster.
    events = [
      decided,
      signed(stranger, {
        kind: 39002,
        content: "",
        created_at: 1_700_000_200,
        tags: list.tags,
      }),
    ];
    channels.refreshList?.();
    await vi.waitFor(() => expect(channels.list().channels).toEqual([]));
  } finally {
    owner.dispose();
  }
});

it("keeps a channel's access and windows while a list that still names the viewer is in transition", async () => {
  const { persistence, channelMedia } = savedState();
  const next = keypair();
  // A handoff that still lists the viewer, whose successor can't be read: the
  // channel is in transition, but the held list names the viewer.
  const events = [
    metadata(relay, channel, "decided", 1_700_000_300, [
      ["private"],
      ["t", "stream"],
      ["membership_authority", next.pubkey],
    ]),
    signed(authority, {
      kind: 39002,
      content: "",
      created_at: 1_700_000_200,
      tags: [
        ...list.tags.filter(([name]) => name !== "valid_until"),
        ["membership_authority", next.pubkey],
      ],
    }),
  ];
  const served = readerOf(
    () => events,
    (filters) => {
      if (
        (filters as readonly ReadFilter[]).some((f) =>
          f.authors?.includes(next.pubkey),
        )
      )
        throw new Error("relay unavailable");
    },
  );
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      membershipAuthority: true,
      media: () => undefined,
      query: served,
    },
    { persistence, channelMedia },
  );
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(channels.list().status).toBe("ready"));
    channels.ensure(channel);
    await vi.waitFor(() =>
      expect(channels.membership?.(channel)?.status).toBe("transition"),
    );
    for (let tick = 0; tick < 10; tick++) await flush();
    // Access isn't withheld for the status: the list names the viewer.
    expect(channels.get?.(channel)).toBeDefined();
    expect(channels.list().channels.map(({ id }) => id)).toEqual([channel]);
    expect(channels.window(channel).status).not.toBe("idle");
    expect(persistence.remove).not.toHaveBeenCalled();
  } finally {
    owner.dispose();
  }
});

it("clears a channel's saved history when a handoff's roster omits the viewer, and restores them from a later list that names them", async () => {
  const next = keypair();
  const { persistence, channelMedia } = savedState();
  let events: RelayEvent[] = [list, decided];
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      membershipAuthority: true,
      media: () => undefined,
      query: async (filters) =>
        filters.flatMap((filter) =>
          events
            .filter((event) => matchesEvent(event, filter))
            .slice(0, filter.limit),
        ),
    },
    { persistence, channelMedia },
  );
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(channels.list().status).toBe("ready"));
    // The authority handed off, removing the viewer, and the next authority
    // has published nothing: the handoff is the list, and it omits the viewer.
    const handedOff = [
      metadata(relay, channel, "decided", 1_700_000_300, [
        ["private"],
        ["t", "stream"],
        ["membership_authority", next.pubkey],
      ]),
      signed(authority, {
        kind: 39002,
        content: "",
        created_at: 1_700_000_200,
        tags: [
          ...list.tags.filter(
            ([name, value]) =>
              name !== "valid_until" && value !== viewer.pubkey,
          ),
          ["membership_authority", next.pubkey],
        ],
      }),
    ];
    events = handedOff;
    await channels.resolve?.([channel], { consistency: "strong" });
    // Removal as on any channel: history and media go, agents are told.
    await vi.waitFor(() => {
      expect(persistence.remove).toHaveBeenCalledWith(channel);
      expect(channelMedia.forget).toHaveBeenCalledWith([channel]);
    });
    expect(channels.get?.(channel)).toBeUndefined();
    expect(channels.revoked?.(channel)).toBe(true);
    expect(owner.session.agentMessageAccess(viewer.pubkey, { channel })).toBe(
      "denied",
    );
    // A later list that names the viewer restores them through the ordinary
    // path.
    events = [
      ...handedOff,
      signed(next, {
        kind: 39002,
        content: "",
        created_at: 1_700_000_400,
        tags: list.tags.filter(([name]) => name !== "valid_until"),
      }),
    ];
    await channels.resolve?.([channel], { consistency: "strong" });
    await vi.waitFor(() =>
      expect(channels.get?.(channel)).toMatchObject({
        membershipAuthority: next.pubkey,
      }),
    );
    expect(channels.revoked?.(channel)).toBe(false);
  } finally {
    owner.dispose();
  }
});

it("doesn't mark a channel removed when the writer's first answer is only its private metadata", async () => {
  const { persistence, channelMedia } = savedState();
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      membershipAuthority: true,
      media: () => undefined,
      query: readerOf(() => [decided]),
    },
    { persistence, channelMedia },
  );
  const channels = owner.session.channels;
  try {
    await channels
      .settleMembership?.([channel], { consistency: "strong" })
      .catch(() => {});
    expect(channels.revoked?.(channel)).toBe(false);
    expect(persistence.remove).not.toHaveBeenCalled();
    expect(channelMedia.forget).not.toHaveBeenCalled();
  } finally {
    owner.dispose();
  }
});

it("deletes saved history when the next authority's first list omits the viewer, within one read", async () => {
  const next = keypair();
  const { persistence, channelMedia } = savedState();
  const roster = (
    signer: ReturnType<typeof keypair>,
    created_at: number,
    extra: readonly string[][],
    withViewer: boolean,
  ): RelayEvent =>
    signed(signer, {
      kind: 39002,
      content: "",
      created_at,
      tags: [
        ...list.tags.filter(
          ([name, value]) =>
            name !== "valid_until" && (withViewer || value !== viewer.pubkey),
        ),
        ...extra,
      ],
    });
  const handedOff = metadata(relay, channel, "decided", 1_700_000_300, [
    ["private"],
    ["t", "stream"],
    ["membership_authority", next.pubkey],
  ]);
  // The handoff still names the viewer, so access holds while the next
  // authority's list is owed.
  const handoff = roster(
    authority,
    1_700_000_200,
    [["membership_authority", next.pubkey]],
    true,
  );
  let events: RelayEvent[] = [list, decided];
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      membershipAuthority: true,
      media: () => undefined,
      query: async (filters) =>
        filters.flatMap((filter) =>
          events
            .filter((event) => matchesEvent(event, filter))
            .slice(0, filter.limit),
        ),
    },
    { persistence, channelMedia },
  );
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(channels.get?.(channel)).toBeDefined());
    // Everything arrives in one read: the handoff and the successor's first
    // list, which omits the viewer.
    events = [handedOff, handoff, roster(next, 1_700_000_400, [], false)];
    await channels.resolve?.([channel], { consistency: "strong" });
    await vi.waitFor(() => {
      expect(persistence.remove).toHaveBeenCalledWith(channel);
      expect(channelMedia.forget).toHaveBeenCalledWith([channel]);
    });
    expect(channels.get?.(channel)).toBeUndefined();
    expect(channels.revoked?.(channel)).toBe(true);
  } finally {
    owner.dispose();
  }
});

it("drops a channel the current authority removed the viewer from, though a past handoff still lists them", async () => {
  const next = keypair();
  const roster = (
    signer: ReturnType<typeof keypair>,
    created_at: number,
    extra: readonly string[][] = [],
    withViewer = true,
  ): RelayEvent =>
    signed(signer, {
      kind: 39002,
      content: "",
      created_at,
      tags: [
        ...list.tags.filter(
          ([name, value]) =>
            name !== "valid_until" && (withViewer || value !== viewer.pubkey),
        ),
        ...extra,
      ],
    });
  const handedOff = metadata(relay, channel, "decided", 1_700_000_300, [
    ["private"],
    ["t", "stream"],
    ["membership_authority", next.pubkey],
  ]);
  // The relay keeps serving the handoff, which names the viewer.
  const handoff = roster(authority, 1_700_000_200, [
    ["membership_authority", next.pubkey],
  ]);
  let events: RelayEvent[] = [handedOff, handoff, roster(next, 1_700_000_400)];
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    membershipAuthority: true,
    media: () => undefined,
    query: async (filters) =>
      filters.flatMap((filter) =>
        events
          .filter((event) => matchesEvent(event, filter))
          .slice(0, filter.limit),
      ),
  });
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() =>
      expect(channels.get?.(channel)?.membershipAuthority).toBe(next.pubkey),
    );
    events = [handedOff, handoff, roster(next, 1_700_000_500, [], false)];
    channels.refreshList?.();
    await vi.waitFor(() =>
      expect(channels.list().channels.map(({ id }) => id)).not.toContain(
        channel,
      ),
    );
  } finally {
    owner.dispose();
  }
});

it("drops a channel on a fresh start when the next authority already removed the viewer", async () => {
  const next = keypair();
  const handedOff = metadata(relay, channel, "decided", 1_700_000_300, [
    ["private"],
    ["t", "stream"],
    ["membership_authority", next.pubkey],
  ]);
  // The served handoff names the viewer; the next authority's list doesn't,
  // so a viewer-scoped read never returns it.
  const handoff = signed(authority, {
    kind: 39002,
    content: "",
    created_at: 1_700_000_200,
    tags: [
      ...list.tags.filter(([name]) => name !== "valid_until"),
      ["membership_authority", next.pubkey],
    ],
  });
  const removed = signed(next, {
    kind: 39002,
    content: "",
    created_at: 1_700_000_400,
    tags: list.tags.filter(
      ([name, value]) => name !== "valid_until" && value !== viewer.pubkey,
    ),
  });
  const events = [handedOff, handoff, removed];
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    membershipAuthority: true,
    media: () => undefined,
    query: async (filters) =>
      filters.flatMap((filter) =>
        events
          .filter((event) => matchesEvent(event, filter))
          .slice(0, filter.limit),
      ),
  });
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(channels.list().status).toBe("ready"));
    await vi.waitFor(() =>
      expect(channels.get?.(channel)?.members ?? []).not.toContain(
        viewer.pubkey,
      ),
    );
    channels.refreshList?.();
    await vi.waitFor(() =>
      expect(channels.list().channels.map(({ id }) => id)).not.toContain(
        channel,
      ),
    );
  } finally {
    owner.dispose();
  }
});

it("finds a channel with many past handoffs by its current authority", async () => {
  const keys = Array.from({ length: 6 }, () => keypair());
  const current = keys.at(-1) ?? authority;
  const events: RelayEvent[] = [
    metadata(relay, channel, "decided", 1_700_000_900, [
      ["private"],
      ["t", "stream"],
      ["membership_authority", current.pubkey],
    ]),
    // Each past authority's handoff stays served, and names the viewer.
    ...keys.map((key, index) =>
      signed(key, {
        kind: 39002,
        content: "",
        created_at: 1_700_000_100 + index,
        tags: [
          ...list.tags,
          ...(keys[index + 1]
            ? [["membership_authority", keys[index + 1]?.pubkey ?? ""]]
            : []),
        ],
      }),
    ),
  ];
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    membershipAuthority: true,
    media: () => undefined,
    query: async (filters) =>
      filters.flatMap((filter) =>
        events
          .filter((event) => matchesEvent(event, filter))
          .slice(0, filter.limit),
      ),
  });
  try {
    await owner.session.channels.resolve?.([channel]);
    expect(owner.session.channels.get?.(channel)).toMatchObject({
      membershipAuthority: current.pubkey,
      viewerMembership: { joined: true },
    });
  } finally {
    owner.dispose();
  }
});

it("reads channels that share an authority key in one batch", async () => {
  const service = keypair(),
    next = keypair();
  const other = "66666666-6666-4666-8666-666666666666";
  const named = (id: string, key: ReturnType<typeof keypair>) =>
    metadata(relay, id, id, 1_700_000_900, [
      ["private"],
      ["t", "stream"],
      ["membership_authority", key.pubkey],
    ]);
  const lists = (
    id: string,
    key: ReturnType<typeof keypair>,
    created_at: number,
    extra: readonly string[][] = [],
  ) =>
    signed(key, {
      kind: 39002,
      content: "",
      created_at,
      tags: [
        ...list.tags.map((entry) =>
          entry[0] === "d" ? ["d", id] : [...entry],
        ),
        ...extra,
      ],
    });
  // `service` holds `channel`, and handed `other` to `next`, whose list is
  // out; the relay still serves the handoff.
  const events: RelayEvent[] = [
    named(channel, service),
    named(other, next),
    lists(channel, service, 1_700_000_100),
    lists(other, service, 1_700_000_100, [
      ["membership_authority", next.pubkey],
    ]),
    lists(other, next, 1_700_000_200),
  ];
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    membershipAuthority: true,
    media: () => undefined,
    query: async (filters) =>
      filters.flatMap((filter) =>
        events
          .filter((event) => matchesEvent(event, filter))
          .slice(0, filter.limit),
      ),
  });
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(channels.list().status).toBe("ready"));
    await expect(
      channels.resolve?.([channel, other], { consistency: "strong" }),
    ).resolves.toBeUndefined();
    expect(channels.get?.(other)?.membershipAuthority).toBe(next.pubkey);
    expect(channels.get?.(channel)?.membershipAuthority).toBe(service.pubkey);
  } finally {
    owner.dispose();
  }
});

// The authority is in transition when the relay's metadata names another key
// than the chain of signed lists reached, or a read to catch up is owed. Each
// consumer asks discovery's one answer; none derives the signer on its own.
const stepped = (
  signer: ReturnType<typeof keypair>,
  created_at: number,
  {
    extra = [],
    members = [viewer.pubkey],
  }: { extra?: readonly string[][]; members?: readonly string[] } = {},
): RelayEvent =>
  signed(signer, {
    kind: 39002,
    content: "",
    created_at,
    tags: [
      ["d", channel],
      ["t", "stream"],
      ["P", authority.pubkey],
      ["p", authority.pubkey, "", "owner"],
      ...members.map((key) => ["p", key, "", "member"]),
      ...extra,
    ],
  });
const naming = (key: ReturnType<typeof keypair>, created_at: number) =>
  metadata(relay, channel, "decided", created_at, [
    ["private"],
    ["t", "stream"],
    ["membership_authority", key.pubkey],
  ]);
const readerOf =
  (events: () => readonly RelayEvent[], before?: (filters: never) => unknown) =>
  async (filters: readonly import("./events").ReadFilter[]) => {
    await before?.(filters as never);
    return filters.flatMap((filter) =>
      events()
        .filter((event) => matchesEvent(event, filter))
        .slice(0, filter.limit),
    );
  };

it("keeps a failed send while a scan sees only the next authority's list after a missed handoff", async () => {
  const next = keypair();
  const stranded: OutgoingEvent = {
    event: message(viewer, channel, "Never sent", 1_700_000_000),
    delivery: "failed",
    error: "restricted: slow down",
  };
  let records: readonly OutgoingEvent[] = [stranded];
  let events: RelayEvent[] = [list, decided];
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      membershipAuthority: true,
      media: () => undefined,
      query: readerOf(() => events),
      writer: {
        kinds: [9, 9007],
        sign: async (template) => signed(viewer, template),
        publish: async () => {},
      },
    },
    {
      outboxStorage: {
        load: () => records,
        save: (next) => {
          records = structuredClone(next);
        },
      },
    },
  );
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(channels.list().channels).toHaveLength(1));
    // The authority handed off unseen, taking the viewer off its handoff list;
    // the next authority lists them again. A viewer-scoped scan returns only
    // that list, which the chain, still at the old authority, can't take.
    events = [
      naming(next, 1_700_000_300),
      stepped(authority, 1_700_000_200, {
        extra: [["membership_authority", next.pubkey]],
        members: [],
      }),
      stepped(next, 1_700_000_400),
    ];
    channels.refreshList?.();
    await vi.waitFor(() =>
      expect(channels.get?.(channel)?.membershipAuthority).toBe(next.pubkey),
    );
    for (let tick = 0; tick < 10; tick++) await flush();
    expect(channels.list().channels.map(({ id }) => id)).toEqual([channel]);
    expect(owner.session.outbox?.snapshot()).toMatchObject([
      { delivery: "failed" },
    ]);
    expect(records).toHaveLength(1);
  } finally {
    owner.dispose();
  }
});

it("asks the channel's authority, not the relay, before a failed send is dropped for lack of a list", async () => {
  const stranded: OutgoingEvent = {
    event: message(viewer, channel, "Never sent", 1_700_000_000),
    delivery: "failed",
    error: "restricted: slow down",
  };
  let records: readonly OutgoingEvent[] = [stranded];
  const events = [list, decided];
  const strongAuthors: string[] = [];
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      membershipAuthority: true,
      media: () => undefined,
      // A lagging replica returns nothing to the scan, so no metadata is
      // cached; only a strong read sees the channel.
      query: async (filters) => {
        const strong = filters.some(
          (filter) => filter.consistency === "strong",
        );
        for (const filter of filters)
          if (strong && filter.kinds?.includes(39002))
            strongAuthors.push(...(filter.authors ?? []));
        return strong ? await readerOf(() => events)(filters) : [];
      },
      writer: {
        kinds: [9, 9007],
        sign: async (template) => signed(viewer, template),
        publish: async () => {},
      },
    },
    {
      outboxStorage: {
        load: () => records,
        save: (next) => {
          records = structuredClone(next);
        },
      },
    },
  );
  try {
    owner.session.channels.ensureList();
    await vi.waitFor(() => expect(strongAuthors).toContain(authority.pubkey));
    for (let tick = 0; tick < 10; tick++) await flush();
    expect(owner.session.outbox?.snapshot()).toMatchObject([
      { delivery: "failed" },
    ]);
    expect(records).toHaveLength(1);
  } finally {
    owner.dispose();
  }
});

it("restores the signer of the saved list, not the metadata saved beside it", async () => {
  const next = keypair(),
    added = keypair();
  // A restart found A's list saved with metadata that already names B: the
  // save landed while the handoff read was still out.
  const saved = [list, naming(next, 1_700_000_300)];
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
  const persistence: HeadPersistence = {
    read: async () => [],
    roster: cachedRoster(relay.pubkey, saved),
    writeStartup: async () => {},
    write: async () => {},
    remove: async () => {},
    retain: async () => {},
    clear: async () => {},
    close: () => {},
  };
  const owner = createRelaySession(
    { ...wire.transport, membershipAuthority: true },
    { persistence, prepared: true },
  );
  try {
    await owner.restore();
    // Offline, the channel stays on the signer its saved list reached.
    expect(owner.session.channels.get?.(channel)).toMatchObject({
      cached: true,
      membershipAuthority: authority.pubkey,
    });
    expect(owner.session.channels.membership?.(channel)).toEqual({
      signer: authority.pubkey,
      status: "transition",
    });
  } finally {
    owner.dispose();
  }
  // Back online, the relay serves B's list but not A's handoff: B has no
  // signed step from A, so its list never counts.
  const events = [
    naming(next, 1_700_000_300),
    stepped(next, 1_700_000_400, { members: [viewer.pubkey, added.pubkey] }),
  ];
  const online = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      membershipAuthority: true,
      media: () => undefined,
      query: readerOf(() => events),
    },
    {
      persistence: {
        ...persistence,
        roster: cachedRoster(relay.pubkey, saved),
      },
      prepared: true,
    },
  );
  try {
    await online.restore();
    online.session.channels.ensureList();
    await vi.waitFor(() =>
      expect(online.session.live.snapshot().roster.state).toBe("verified"),
    );
    for (let tick = 0; tick < 10; tick++) await flush();
    const summary = online.session.channels.get?.(channel);
    expect(summary?.membershipAuthority).toBe(authority.pubkey);
    expect(summary?.members ?? []).not.toContain(added.pubkey);
  } finally {
    online.dispose();
  }
});

it("takes the owner's own list after a self-upgrade this session missed", async () => {
  const creator = keypair(),
    promoted = keypair(),
    added = keypair();
  const relayList = signed(relay, {
    kind: 39002,
    content: "",
    created_at: 1_700_000_100,
    tags: [
      ["d", channel],
      ["t", "stream"],
      ["P", creator.pubkey],
      ["p", creator.pubkey, "", "owner"],
      ["p", promoted.pubkey, "", "owner"],
      ["p", viewer.pubkey, "", "member"],
    ],
  });
  const ordinary = metadata(relay, channel, "decided", 1_700_000_050, [
    ["private"],
    ["t", "stream"],
  ]);
  let events: RelayEvent[] = [ordinary, relayList];
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    membershipAuthority: true,
    media: () => undefined,
    query: readerOf(() => events),
  });
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(channels.list().channels).toHaveLength(1));
    // The owner upgraded the channel to its own key, then published an
    // ordinary list that replaced the upgrade. The relay's old list is still
    // served, and the metadata now names the owner.
    events = [
      metadata(relay, channel, "decided", 1_700_000_300, [
        ["private"],
        ["t", "stream"],
        ["membership_authority", promoted.pubkey],
      ]),
      relayList,
      signed(promoted, {
        kind: 39002,
        content: "",
        created_at: 1_700_000_400,
        tags: [...relayList.tags, ["p", added.pubkey, "", "member"]],
      }),
    ];
    await channels.resolve?.([channel], { consistency: "strong" });
    await vi.waitFor(() =>
      expect(channels.get?.(channel)).toMatchObject({
        membershipAuthority: promoted.pubkey,
        members: expect.arrayContaining([added.pubkey]),
      }),
    );
  } finally {
    owner.dispose();
  }
});

it("follows a missed handoff again on a later lookup after the first read failed", async () => {
  const next = keypair();
  let events: RelayEvent[] = [list, decided];
  let fail = false;
  let failures = 0;
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    membershipAuthority: true,
    media: () => undefined,
    query: readerOf(
      () => events,
      (filters) => {
        // The follow read asks the known authority without `#p`.
        const asked = filters as readonly import("./events").ReadFilter[];
        if (
          fail &&
          asked.some((filter) => filter.kinds?.includes(39002) && !filter["#p"])
        ) {
          failures++;
          fail = false;
          throw new Error("connection lost");
        }
      },
    ),
  });
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(channels.list().channels).toHaveLength(1));
    events = [
      naming(next, 1_700_000_300),
      stepped(authority, 1_700_000_200, {
        extra: [["membership_authority", next.pubkey]],
        members: [],
      }),
      stepped(next, 1_700_000_400),
    ];
    fail = true;
    await channels.resolve?.([channel], { consistency: "strong" });
    await vi.waitFor(() => expect(failures).toBe(1));
    for (let tick = 0; tick < 10; tick++) await flush();
    expect(channels.get?.(channel)?.membershipAuthority).toBe(authority.pubkey);
    // Another lookup finds the channel still behind and asks again.
    await channels.resolve?.([channel], { consistency: "strong" });
    await vi.waitFor(() =>
      expect(channels.get?.(channel)?.membershipAuthority).toBe(next.pubkey),
    );
  } finally {
    owner.dispose();
  }
});

it("won't send a mention a former authority's list still allows while the next authority's list is out", async () => {
  const next = keypair(),
    person = keypair();
  let events: RelayEvent[] = [
    stepped(authority, 1_700_000_100, {
      members: [viewer.pubkey, person.pubkey],
    }),
    decided,
  ];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let gated = false;
  const publish = vi.fn(async () => {});
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      membershipAuthority: true,
      media: () => undefined,
      query: readerOf(
        () => events,
        async (filters) => {
          const asked = filters as readonly import("./events").ReadFilter[];
          // The background follow read for the next authority's list.
          if (
            gated &&
            asked.some(
              (filter) =>
                filter.kinds?.includes(39002) &&
                !filter["#p"] &&
                filter.consistency !== "strong",
            )
          )
            await gate;
        },
      ),
      writer: {
        kinds: [9, 9007],
        sign: async (template) => signed(viewer, template),
        publish,
      },
    },
    { outboxStorage: { load: () => [], save: () => {} } },
  );
  try {
    owner.session.channels.ensureList();
    await vi.waitFor(() =>
      expect(owner.session.channels.list().channels).toHaveLength(1),
    );
    // The authority handed off unseen. Its handoff still lists `person`; the
    // next authority's list, not yet read, doesn't.
    events = [
      naming(next, 1_700_000_300),
      stepped(authority, 1_700_000_200, {
        extra: [["membership_authority", next.pubkey]],
        members: [viewer.pubkey, person.pubkey],
      }),
      stepped(next, 1_700_000_400),
    ];
    gated = true;
    const sent = owner.session.outbox?.send({
      kind: 9,
      content: "hello",
      tags: [
        ["h", channel],
        ["p", person.pubkey],
      ],
    });
    for (let tick = 0; tick < 20; tick++) await flush();
    expect(publish).not.toHaveBeenCalled();
    release();
    await vi.waitFor(() =>
      expect(owner.session.outbox?.snapshot()).toMatchObject([
        {
          delivery: "failed",
          error: expect.stringMatching(/no longer a channel member/),
        },
      ]),
    );
    expect(publish).not.toHaveBeenCalled();
    expect(sent).toBeDefined();
  } finally {
    owner.dispose();
  }
});

it("batches the write check's roster reads per signer, each channel with its settled authority", async () => {
  const second = "55555555-5555-4555-8555-555555555555";
  const plain = "66666666-6666-4666-8666-666666666666";
  const roster = (
    signer: ReturnType<typeof keypair>,
    id: string,
    created_at: number,
  ) =>
    signed(signer, {
      kind: 39002,
      content: "",
      created_at,
      tags: [
        ["d", id],
        ["t", "stream"],
        ["P", authority.pubkey],
        ["p", authority.pubkey, "", "owner"],
        ["p", viewer.pubkey, "", "member"],
      ],
    });
  const named = (id: string, ...extra: string[][]) =>
    metadata(relay, id, id, 1_700_000_000, [
      ["private"],
      ["t", "stream"],
      ...extra,
    ]);
  const events: RelayEvent[] = [
    named(channel, ["membership_authority", authority.pubkey]),
    named(second, ["membership_authority", authority.pubkey]),
    named(plain),
    roster(authority, channel, 1_700_000_100),
    roster(authority, second, 1_700_000_100),
    roster(relay, plain, 1_700_000_100),
  ];
  const strong: { ids: string[]; signers: string[] }[] = [];
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      membershipAuthority: true,
      media: () => undefined,
      query: async (filters) => {
        const rosters = filters.find(
          (filter) =>
            filter.consistency === "strong" && filter.kinds?.includes(39002),
        );
        if (rosters)
          strong.push({
            ids: [...(rosters["#d"] ?? [])],
            signers: [...(rosters.authors ?? [])],
          });
        return readerOf(() => events)(filters);
      },
      writer: {
        kinds: [9, 9007],
        sign: async (template) => signed(viewer, template),
        publish: async () => {},
      },
    },
    { outboxStorage: { load: () => [], save: () => {} } },
  );
  try {
    owner.session.channels.ensureList();
    await vi.waitFor(() =>
      expect(owner.session.channels.list().channels).toHaveLength(3),
    );
    strong.length = 0;
    await Promise.all(
      [channel, second, plain].map((id) =>
        owner.session.channelWrites.refreshMembership(id),
      ),
    );
    // One read for the authority's channels, one for the relay's: no
    // channel is asked of a signer other than its own.
    expect(strong).toHaveLength(2);
    expect(strong).toContainEqual({
      ids: expect.arrayContaining([channel, second]),
      signers: [authority.pubkey],
    });
    expect(strong).toContainEqual({ ids: [plain], signers: [relay.pubkey] });
  } finally {
    owner.dispose();
  }
});

it("keeps a channel in transition when a handoff lands while the read that follows it is in flight", async () => {
  const next = keypair(),
    added = keypair();
  const handoff = stepped(authority, 1_700_000_200, {
    extra: [["membership_authority", next.pubkey]],
  });
  let handoffServed = false;
  let moved = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let gated = false;
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    membershipAuthority: true,
    media: () => undefined,
    query: readerOf(
      () =>
        !moved
          ? [list, decided]
          : [
              naming(next, 1_700_000_300),
              stepped(next, 1_700_000_400, {
                members: [viewer.pubkey, added.pubkey],
              }),
              ...(handoffServed ? [handoff] : []),
            ],
      async (filters) => {
        const asked = filters as readonly import("./events").ReadFilter[];
        // The follow read for the old authority, which a live handoff passes.
        if (
          gated &&
          asked.some(
            (filter) =>
              filter.kinds?.includes(39002) &&
              !filter["#p"] &&
              filter.consistency !== "strong",
          )
        )
          await gate;
      },
    ),
  });
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(channels.list().channels).toHaveLength(1));
    // Metadata names the next authority: the app follows the old one.
    moved = true;
    gated = true;
    await channels.resolve?.([channel], { consistency: "strong" });
    expect(channels.membership?.(channel)?.status).toBe("transition");
    // The handoff arrives by another read while that follow is out. The
    // follow asked only the old authority, so the next authority's own list
    // is still owed.
    handoffServed = true;
    await channels.resolve?.([channel], { consistency: "strong" });
    expect(channels.membership?.(channel)).toEqual({
      signer: next.pubkey,
      status: "transition",
    });
    release();
    await vi.waitFor(() =>
      expect(channels.get?.(channel)).toMatchObject({
        membershipAuthority: next.pubkey,
        members: expect.arrayContaining([added.pubkey]),
      }),
    );
    expect(channels.membership?.(channel)?.status).toBe("settled");
  } finally {
    owner.dispose();
  }
});

it("drops a failed send for a channel the viewer can no longer read at all, as an ordinary relay channel", async () => {
  const stranded: OutgoingEvent = {
    event: message(viewer, channel, "Never sent", 1_700_000_000),
    delivery: "failed",
    error: "restricted: slow down",
  };
  let records: readonly OutgoingEvent[] = [stranded];
  // Removed while offline from a private channel: the relay serves the
  // viewer neither its metadata nor a list that names them.
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      membershipAuthority: true,
      media: () => undefined,
      query: async () => [],
      writer: {
        kinds: [9, 9007],
        sign: async (template) => signed(viewer, template),
        publish: async () => {},
      },
    },
    {
      outboxStorage: {
        load: () => records,
        save: (next) => {
          records = structuredClone(next);
        },
      },
    },
  );
  try {
    owner.session.channels.ensureList();
    await vi.waitFor(() =>
      expect(owner.session.outbox?.snapshot()).toEqual([]),
    );
    expect(records).toHaveLength(0);
  } finally {
    owner.dispose();
  }
});

it("retries a follow read that failed on the next scan, which then drops a channel the next authority removed the viewer from", async () => {
  const next = keypair();
  let events: RelayEvent[] = [list, decided];
  let fail = false;
  let failures = 0;
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    membershipAuthority: true,
    media: () => undefined,
    query: readerOf(
      () => events,
      (filters) => {
        const asked = filters as readonly import("./events").ReadFilter[];
        if (
          fail &&
          asked.some((filter) => filter.kinds?.includes(39002) && !filter["#p"])
        ) {
          failures++;
          fail = false;
          throw new Error("connection lost");
        }
      },
    ),
  });
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(channels.list().channels).toHaveLength(1));
    // The metadata already names the next authority, whose list removed the
    // viewer; the old authority's handoff, still serving, names them.
    events = [
      naming(next, 1_700_000_300),
      stepped(authority, 1_700_000_200, {
        extra: [["membership_authority", next.pubkey]],
      }),
      stepped(next, 1_700_000_400, { members: [] }),
    ];
    fail = true;
    await channels.resolve?.([channel], { consistency: "strong" });
    await vi.waitFor(() => expect(failures).toBe(1));
    for (let tick = 0; tick < 10; tick++) await flush();
    // Viewer-scoped reads keep returning the handoff: still listed, in transition.
    expect(channels.list().channels.map(({ id }) => id)).toEqual([channel]);
    expect(channels.membership?.(channel)?.status).toBe("transition");
    channels.refreshList?.();
    await vi.waitFor(() => expect(channels.list().channels).toEqual([]));
  } finally {
    owner.dispose();
  }
});

// Round 3: a settled chain is what this session has read, not what the relay
// has confirmed. A scan that can't decide a channel in transition leaves it
// as it was. The mention check asks the chain before it judges recipients.

it("keeps a failed send when the writer already has the list that restored the viewer, though the replica still shows the handoff", async () => {
  const next = keypair();
  const stranded: OutgoingEvent = {
    event: message(viewer, channel, "Never sent", 1_700_000_000),
    delivery: "failed",
    error: "restricted: slow down",
  };
  let records: readonly OutgoingEvent[] = [stranded];
  const handoff = stepped(authority, 1_700_000_200, {
    extra: [["membership_authority", next.pubkey]],
    members: [],
  });
  let lagging = false;
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      membershipAuthority: true,
      media: () => undefined,
      query: async (filters) => {
        const strong = filters.some(
          (filter) => filter.consistency === "strong",
        );
        // The writer has B's list and metadata; the replica has only A's
        // handoff, which no longer names the viewer.
        const truth = [
          naming(next, 1_700_000_300),
          handoff,
          stepped(next, 1_700_000_400),
        ];
        return readerOf(() =>
          !lagging ? [list, decided] : strong ? truth : [decided, handoff],
        )(filters);
      },
      writer: {
        kinds: [9, 9007],
        sign: async (template) => signed(viewer, template),
        publish: async () => {},
      },
    },
    {
      outboxStorage: {
        load: () => records,
        save: (saved) => {
          records = structuredClone(saved);
        },
      },
    },
  );
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(channels.list().channels).toHaveLength(1));
    lagging = true;
    // The replica scan lists nothing: access is denied, A stays settled.
    channels.refreshList?.();
    await vi.waitFor(() =>
      expect(channels.get?.(channel)?.membershipAuthority).toBe(next.pubkey),
    );
    for (let tick = 0; tick < 10; tick++) await flush();
    expect(owner.session.outbox?.snapshot()).toMatchObject([
      { delivery: "failed" },
    ]);
    expect(records).toHaveLength(1);
  } finally {
    owner.dispose();
  }
});

it("keeps a channel's saved signer through a scan that can't decide it, across two restarts", async () => {
  const next = keypair();
  const saved = writableRoster(relay.pubkey, [
    list,
    naming(next, 1_700_000_300),
  ]);
  const open = (events: () => RelayEvent[]) =>
    createRelaySession(
      {
        viewer: viewer.pubkey,
        relayAuthor: relay.pubkey,
        membershipAuthority: true,
        media: () => undefined,
        query: readerOf(events),
      },
      {
        persistence: {
          read: async () => [],
          roster: saved,
          writeStartup: async () => {},
          write: async () => {},
          remove: async () => {},
          retain: async () => {},
          clear: async () => {},
          close: () => {},
        },
        prepared: true,
      },
    );
  // The relay serves B's list and metadata, not A's handoff.
  const first = open(() => [
    naming(next, 1_700_000_300),
    stepped(next, 1_700_000_400),
  ]);
  try {
    await first.restore();
    first.session.channels.ensureList();
    await vi.waitFor(() =>
      expect(first.session.live.snapshot().roster.state).toBe("verified"),
    );
    // Let the save land.
    await new Promise((resolve) => setTimeout(resolve, 700));
  } finally {
    first.dispose();
  }
  const second = open(() => []);
  try {
    await second.restore();
    // Offline, the channel is still on the signer its saved list reached.
    expect(second.session.channels.get?.(channel)).toMatchObject({
      cached: true,
      membershipAuthority: authority.pubkey,
    });
  } finally {
    second.dispose();
  }
});

it.each([
  ["an empty scan can't decide", "lists the viewer", false, true],
  ["an empty scan can't decide", "removed the viewer", false, false],
  ["that starts while the head is verified", "lists the viewer", true, true],
])(
  "holds a days-old saved head through a handoff %s, until the next authority's list %s",
  async (_handoff, _list, verifying, member) => {
    const next = keypair();
    let live!: LiveCallbacks;
    let reached = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let heads: SavedHead[] = [
      {
        channelId: channel,
        savedAt: Date.now() - 3 * 24 * 60 * 60 * 1000,
        events: [
          message(authority, channel, "saved", 10),
          bounds(relay, channel, "head", {
            has_more: false,
            next_cursor: null,
          }),
        ],
        profiles: [],
      },
    ];
    let served: RelayEvent[] = verifying ? [list, decided] : [];
    let publish!: () => void;
    let published: Promise<void> | undefined;
    const answer = readerOf(
      () => served,
      () => published,
    );
    const owner = createRelaySession(
      {
        viewer: viewer.pubkey,
        relayAuthor: relay.pubkey,
        membershipAuthority: true,
        media: () => undefined,
        // The channel's own read never answers: only saved rows can show.
        query: async (filters) =>
          filters.some((filter) => filter["#h"])
            ? new Promise<RelayEvent[]>(() => {})
            : answer(filters),
        verifyStored: async (events) => {
          if (events.some((event) => (event as RelayEvent).kind === 9)) {
            reached = true;
            if (verifying) await gate;
          }
          // No host verifier: the store verifies in JavaScript.
          throw new Error("unavailable");
        },
        subscribe(callbacks) {
          live = callbacks;
          return { update() {}, retry() {}, dispose() {} };
        },
      },
      {
        persistence: {
          read: async () => [...heads],
          roster: writableRoster(relay.pubkey, [
            list,
            verifying ? decided : naming(next, 1_700_000_300),
          ]),
          writeStartup: async () => {},
          write: async () => {},
          remove: async (id) => {
            heads = heads.filter((head) => head.channelId !== id);
          },
          retain: async () => {},
          clear: async () => {},
          close: () => {},
        },
        prepared: true,
      },
    );
    const channels = owner.session.channels;
    const scanned = () =>
      vi.waitFor(() =>
        expect(owner.session.live.snapshot().roster.state).toBe("verified"),
      );
    try {
      await owner.restore();
      channels.ensureList();
      await scanned();
      channels.ensure(channel);
      if (verifying) {
        await vi.waitFor(() => expect(reached).toBe(true));
        // The relay names the next authority but hasn't answered the read that
        // follows it.
        published = new Promise<void>((resolve) => {
          publish = resolve;
        });
        live.receive([naming(next, 1_700_000_300)]);
        await flush();
        release();
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
      // Kept through the handoff, but no list has settled the viewer.
      expect(channels.get?.(channel)).toBeDefined();
      expect(channels.window(channel).rows).toEqual([]);
      served = [
        naming(next, 1_700_000_300),
        stepped(authority, 1_700_000_200, {
          extra: [["membership_authority", next.pubkey]],
        }),
        stepped(next, 1_700_000_400, member ? {} : { members: [] }),
      ];
      // That read alone settles the channel: no later scan restores its head.
      if (verifying) publish();
      else channels.refreshList?.();
      if (member) {
        await vi.waitFor(() =>
          expect(channels.window(channel)).toMatchObject({
            freshness: "cached",
            rows: [{ content: "saved" }],
          }),
        );
        return;
      }
      await vi.waitFor(() => expect(heads).toEqual([]));
      expect(channels.window(channel).rows).toEqual([]);
    } finally {
      owner.dispose();
    }
  },
);

it("follows an omitted channel's failed catch-up again on the next scan", async () => {
  const next = keypair();
  const open = (key: ReturnType<typeof keypair>, created_at: number) =>
    metadata(relay, channel, "decided", created_at, [
      ["public"],
      ["t", "stream"],
      ["membership_authority", key.pubkey],
    ]);
  let events: RelayEvent[] = [list, open(authority, 1_700_000_050)];
  let fail = false;
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    membershipAuthority: true,
    media: () => undefined,
    query: readerOf(
      () => events,
      (filters) => {
        const asked = filters as readonly import("./events").ReadFilter[];
        if (
          fail &&
          asked.some((filter) => filter.kinds?.includes(39002) && !filter["#p"])
        ) {
          fail = false;
          throw new Error("timed out");
        }
      },
    ),
  });
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(channels.list().channels).toHaveLength(1));
    // A's handoff and B's list both leave the viewer out: no scan returns
    // an event for this channel.
    events = [
      open(next, 1_700_000_300),
      stepped(authority, 1_700_000_200, {
        extra: [["membership_authority", next.pubkey]],
        members: [],
      }),
      stepped(next, 1_700_000_400, { members: [] }),
    ];
    fail = true;
    await channels.resolve?.([channel], { consistency: "strong" });
    for (let tick = 0; tick < 10; tick++) await flush();
    expect(channels.list().channels).toHaveLength(1);
    channels.refreshList?.();
    await vi.waitFor(() => expect(channels.list().channels).toEqual([]));
  } finally {
    owner.dispose();
  }
});

it("drops a member the next authority removed, though a scan keeps returning the handoff that listed them", async () => {
  const next = keypair();
  const handoff = stepped(authority, 1_700_000_200, {
    extra: [["membership_authority", next.pubkey]],
  });
  let events: RelayEvent[] = [naming(next, 1_700_000_300), handoff];
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    membershipAuthority: true,
    media: () => undefined,
    query: readerOf(() => events),
  });
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    // The first follow finds no list from the next authority yet.
    await vi.waitFor(() => expect(channels.list().channels).toHaveLength(1));
    for (let tick = 0; tick < 10; tick++) await flush();
    expect(channels.membership?.(channel)?.status).toBe("settled");
    // It publishes one that removes the viewer, and the update is missed.
    // Time has passed since the handoff was verified.
    vi.useFakeTimers({ toFake: ["performance"] });
    vi.advanceTimersByTime(10 * 60 * 1000);
    events = [...events, stepped(next, 1_700_000_400, { members: [] })];
    channels.refreshList?.();
    await vi.waitFor(() => expect(channels.list().channels).toEqual([]));
  } finally {
    vi.useRealTimers();
    owner.dispose();
  }
});

it("takes a self-upgrade's list though its metadata is dated before the relay's list", async () => {
  const creator = keypair(),
    promoted = keypair(),
    added = keypair();
  const relayList = signed(relay, {
    kind: 39002,
    content: "",
    created_at: 1_700_000_400,
    tags: [
      ["d", channel],
      ["t", "stream"],
      ["P", creator.pubkey],
      ["p", creator.pubkey, "", "owner"],
      ["p", promoted.pubkey, "", "owner"],
      ["p", viewer.pubkey, "", "member"],
    ],
  });
  let events: RelayEvent[] = [
    metadata(relay, channel, "decided", 1_700_000_050, [
      ["private"],
      ["t", "stream"],
    ]),
    relayList,
  ];
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    membershipAuthority: true,
    media: () => undefined,
    query: readerOf(() => events),
  });
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(channels.list().channels).toHaveLength(1));
    // The relay orders metadata and lists separately: the metadata naming the
    // owner is dated before the relay's own list, after the metadata it replaces.
    events = [
      metadata(relay, channel, "decided", 1_700_000_100, [
        ["private"],
        ["t", "stream"],
        ["membership_authority", promoted.pubkey],
      ]),
      relayList,
      signed(promoted, {
        kind: 39002,
        content: "",
        created_at: 1_700_000_500,
        tags: [...relayList.tags, ["p", added.pubkey, "", "member"]],
      }),
    ];
    await channels.resolve?.([channel], { consistency: "strong" });
    await vi.waitFor(() =>
      expect(channels.get?.(channel)).toMatchObject({
        membershipAuthority: promoted.pubkey,
        members: expect.arrayContaining([added.pubkey]),
      }),
    );
  } finally {
    owner.dispose();
  }
});

it("sends a mention the next authority's list allows, though the old authority's handoff omits the recipient", async () => {
  const next = keypair(),
    person = keypair();
  let events: RelayEvent[] = [
    stepped(authority, 1_700_000_100, {
      members: [viewer.pubkey, person.pubkey],
    }),
    decided,
  ];
  const publish = vi.fn(async () => {});
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      membershipAuthority: true,
      media: () => undefined,
      query: readerOf(() => events),
      writer: {
        kinds: [9, 9007],
        sign: async (template) => signed(viewer, template),
        publish,
      },
    },
    { outboxStorage: { load: () => [], save: () => {} } },
  );
  try {
    owner.session.channels.ensureList();
    await vi.waitFor(() =>
      expect(owner.session.channels.list().channels).toHaveLength(1),
    );
    events = [
      naming(next, 1_700_000_300),
      stepped(authority, 1_700_000_200, {
        extra: [["membership_authority", next.pubkey]],
        members: [viewer.pubkey],
      }),
      stepped(next, 1_700_000_400, { members: [viewer.pubkey, person.pubkey] }),
    ];
    owner.session.outbox?.send({
      kind: 9,
      content: "hello",
      tags: [
        ["h", channel],
        ["p", person.pubkey],
      ],
    });
    await vi.waitFor(() => expect(publish).toHaveBeenCalled());
  } finally {
    owner.dispose();
  }
});

it("won't dispatch a verified mention once the channel's authority is changing", async () => {
  const next = keypair(),
    person = keypair();
  let events: RelayEvent[] = [
    stepped(authority, 1_700_000_100, {
      members: [viewer.pubkey, person.pubkey],
    }),
    decided,
  ];
  let release!: () => void;
  const lockGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let locked!: () => void;
  const lockRequested = new Promise<void>((resolve) => {
    locked = resolve;
  });
  let followGate!: () => void;
  const held = new Promise<void>((resolve) => {
    followGate = resolve;
  });
  let gated = false;
  let records: readonly OutgoingEvent[] = [];
  const publish = vi.fn(async () => {});
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      membershipAuthority: true,
      media: () => undefined,
      query: readerOf(
        () => events,
        async (filters) => {
          const asked = filters as readonly import("./events").ReadFilter[];
          if (
            gated &&
            asked.some(
              (filter) =>
                filter.kinds?.includes(39002) &&
                !filter["#p"] &&
                filter.consistency !== "strong",
            )
          )
            await held;
        },
      ),
      writer: {
        kinds: [9, 9007],
        sign: async (template) => signed(viewer, template),
        publish,
      },
    },
    {
      outboxStorage: {
        load: () => records,
        save: (saved) => {
          records = structuredClone(saved);
        },
        // A waiting send checks again under this lock, just before it publishes.
        lock: async (_id, run) => {
          locked();
          await lockGate;
          return run();
        },
      },
    },
  );
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(channels.list().channels).toHaveLength(1));
    owner.session.outbox?.sendWaiting?.(
      {
        kind: 9,
        content: "hello",
        tags: [
          ["h", channel],
          ["p", person.pubkey],
        ],
      },
      { key: "prompt:1", value: "request-1" },
    );
    // The preflight verified A (settled) and the send waits for its lock.
    await lockRequested;
    // Metadata naming B arrives: the channel is in transition, A's members
    // are still held, and B's follow is pending.
    events = [
      naming(next, 1_700_000_300),
      stepped(authority, 1_700_000_200, {
        extra: [["membership_authority", next.pubkey]],
        members: [viewer.pubkey, person.pubkey],
      }),
      stepped(next, 1_700_000_400, { members: [viewer.pubkey] }),
    ];
    gated = true;
    await channels.resolve?.([channel], { consistency: "strong" });
    expect(channels.membership?.(channel)?.status).toBe("transition");
    release();
    for (let tick = 0; tick < 20; tick++) await flush();
    expect(publish).not.toHaveBeenCalled();
  } finally {
    followGate();
    owner.dispose();
  }
});

it("doesn't confirm a retained handoff again on every scan, only when a different one is taken", async () => {
  const next = keypair(),
    third = keypair();
  const handoff = stepped(authority, 1_700_000_200, {
    extra: [["membership_authority", next.pubkey]],
  });
  let events: RelayEvent[] = [naming(next, 1_700_000_300), handoff];
  // Reads of the lists of an authority without `#p`: the confirmation reads.
  let confirmations = 0;
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    membershipAuthority: true,
    media: () => undefined,
    query: readerOf(
      () => events,
      (filters) => {
        const asked = filters as readonly import("./events").ReadFilter[];
        if (
          asked.some((filter) => filter.kinds?.includes(39002) && !filter["#p"])
        )
          confirmations++;
      },
    ),
  });
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(channels.list().channels).toHaveLength(1));
    for (let tick = 0; tick < 10; tick++) await flush();
    const first = confirmations;
    expect(first).toBeGreaterThan(0);
    // The same handoff, scan after scan: nothing new to ask, and the
    // channel is never in transition.
    for (let scan = 0; scan < 3; scan++) {
      channels.refreshList?.();
      for (let tick = 0; tick < 10; tick++) await flush();
      expect(channels.membership?.(channel)?.status).toBe("settled");
    }
    expect(confirmations).toBe(first);
    // The next authority hands off in turn: a different handoff is taken.
    events = [
      naming(third, 1_700_000_500),
      handoff,
      stepped(next, 1_700_000_400, {
        extra: [["membership_authority", third.pubkey]],
      }),
    ];
    channels.refreshList?.();
    await vi.waitFor(() => expect(confirmations).toBeGreaterThan(first));
    await vi.waitFor(() =>
      expect(channels.membership?.(channel)?.signer).toBe(third.pubkey),
    );
  } finally {
    owner.dispose();
  }
});

// Round 4.

const strandedSend = (): OutgoingEvent => ({
  event: message(viewer, channel, "Never sent", 1_700_000_000),
  delivery: "failed",
  error: "restricted: slow down",
});
const outboxOf = (initial: OutgoingEvent) => {
  let records: readonly OutgoingEvent[] = [initial];
  return {
    records: () => records,
    storage: {
      load: () => records,
      save: (saved: readonly OutgoingEvent[]) => {
        records = structuredClone(saved);
      },
    },
  };
};

it("keeps a failed send the confirming read listed, though the signer hands off before any second read", async () => {
  const next = keypair();
  const outbox = outboxOf(strandedSend());
  const handoff = stepped(authority, 1_700_000_200, {
    extra: [["membership_authority", next.pubkey]],
    members: [],
  });
  let lagging = false;
  let handedOff = false;
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      membershipAuthority: true,
      media: () => undefined,
      query: async (filters) => {
        const strong = filters.some(
          (filter) => filter.consistency === "strong",
        );
        const unfiltered = filters.some(
          (filter) => filter.kinds?.includes(39002) && !filter["#p"],
        );
        const events = !lagging
          ? [list, decided]
          : !strong
            ? [decided]
            : handedOff
              ? [
                  naming(next, 1_700_000_300),
                  handoff,
                  stepped(next, 1_700_000_400),
                ]
              : [list, decided];
        const answer = await readerOf(() => events)(filters);
        // The writer's unfiltered read confirmed the authority; it hands off
        // right after, and the next authority restores the viewer.
        if (lagging && strong && unfiltered) handedOff = true;
        return answer;
      },
      writer: {
        kinds: [9, 9007],
        sign: async (template) => signed(viewer, template),
        publish: async () => {},
      },
    },
    { outboxStorage: outbox.storage },
  );
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(channels.list().channels).toHaveLength(1));
    lagging = true;
    channels.refreshList?.();
    await vi.waitFor(() => expect(handedOff).toBe(true));
    for (let tick = 0; tick < 20; tick++) await flush();
    expect(owner.session.outbox?.snapshot()).toMatchObject([
      { delivery: "failed" },
    ]);
    expect(outbox.records()).toHaveLength(1);
  } finally {
    owner.dispose();
  }
});

it("reads many channels that each have their own authority within the broker's filter limit", async () => {
  const count = 30;
  const ids = Array.from(
    { length: count },
    (_, index) =>
      `${String(index).padStart(8, "0")}-4444-4444-8444-444444444444`,
  );
  const olds = ids.map(() => keypair());
  const news = ids.map(() => keypair());
  const named = (id: string, key: ReturnType<typeof keypair>, at: number) =>
    metadata(relay, id, id, at, [
      ["private"],
      ["t", "stream"],
      ["membership_authority", key.pubkey],
    ]);
  const roster = (
    id: string,
    signer: ReturnType<typeof keypair>,
    at: number,
    next?: ReturnType<typeof keypair>,
  ) =>
    signed(signer, {
      kind: 39002,
      content: "",
      created_at: at,
      tags: [
        ["d", id],
        ["t", "stream"],
        ["P", signer.pubkey],
        ["p", signer.pubkey, "", "owner"],
        ["p", viewer.pubkey, "", "member"],
        ...(next ? [["membership_authority", next.pubkey]] : []),
      ],
    });
  let moved = false;
  const events = () =>
    ids.flatMap((id, index) =>
      !moved
        ? [
            named(id, olds[index] as never, 1_700_000_100),
            roster(id, olds[index] as never, 1_700_000_100),
          ]
        : [
            named(id, news[index] as never, 1_700_000_300),
            roster(id, olds[index] as never, 1_700_000_200, news[index]),
            roster(id, news[index] as never, 1_700_000_400),
          ],
    );
  const limits: number[] = [];
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    membershipAuthority: true,
    media: () => undefined,
    query: async (filters) => {
      limits.push(...filters.map((filter) => filter.limit ?? 0));
      // The browser broker refuses a filter whose limit is over 500.
      if (filters.some((filter) => (filter.limit ?? 0) > 500))
        throw new Error("HTTP 400: limit over 500");
      return readerOf(events)(filters);
    },
  });
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() =>
      expect(channels.list().channels).toHaveLength(count),
    );
    moved = true;
    // Every channel's metadata now names another authority: the lookup, and
    // the follows it starts, each cross channels times signers.
    await channels.resolve?.(ids, { consistency: "strong" });
    await vi.waitFor(() =>
      expect(
        ids.every(
          (id, index) =>
            channels.get?.(id)?.membershipAuthority === news[index]?.pubkey,
        ),
      ).toBe(true),
    );
    expect(Math.max(...limits)).toBeLessThanOrEqual(500);
  } finally {
    owner.dispose();
  }
});

it("takes a self-upgrade's list after a lagging relay list was taken once the metadata named the owner", async () => {
  const creator = keypair(),
    promoted = keypair(),
    added = keypair();
  const relayList = (created_at: number) =>
    signed(relay, {
      kind: 39002,
      content: "",
      created_at,
      tags: [
        ["d", channel],
        ["t", "stream"],
        ["P", creator.pubkey],
        ["p", creator.pubkey, "", "owner"],
        ["p", promoted.pubkey, "", "owner"],
        ["p", viewer.pubkey, "", "member"],
      ],
    });
  const before = metadata(relay, channel, "decided", 1_700_000_050, [
    ["private"],
    ["t", "stream"],
  ]);
  const naming2 = metadata(relay, channel, "decided", 1_700_000_150, [
    ["private"],
    ["t", "stream"],
    ["membership_authority", promoted.pubkey],
  ]);
  let events: RelayEvent[] = [before, relayList(1_700_000_100)];
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    membershipAuthority: true,
    media: () => undefined,
    query: readerOf(() => events),
  });
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(channels.list().channels).toHaveLength(1));
    // The metadata naming the owner is seen first.
    events = [naming2, relayList(1_700_000_100)];
    await channels.resolve?.([channel], { consistency: "strong" });
    // Then a lagging read returns the relay's list from before the upgrade,
    // newer than the one held.
    events = [naming2, relayList(1_700_000_120)];
    await channels.resolve?.([channel], { consistency: "strong" });
    events = [
      naming2,
      relayList(1_700_000_120),
      signed(promoted, {
        kind: 39002,
        content: "",
        created_at: 1_700_000_500,
        tags: [...relayList(1).tags, ["p", added.pubkey, "", "member"]],
      }),
    ];
    await channels.resolve?.([channel], { consistency: "strong" });
    await vi.waitFor(() =>
      expect(channels.get?.(channel)).toMatchObject({
        membershipAuthority: promoted.pubkey,
        members: expect.arrayContaining([added.pubkey]),
      }),
    );
  } finally {
    owner.dispose();
  }
});

it("doesn't roll a saved roster back to an older signer's when a lagging window saves", async () => {
  const next = keypair();
  const saved = writableRoster(relay.pubkey, [list, decided]);
  const open = (events: () => RelayEvent[]) =>
    createRelaySession(
      {
        viewer: viewer.pubkey,
        relayAuthor: relay.pubkey,
        membershipAuthority: true,
        media: () => undefined,
        query: readerOf(events),
      },
      {
        persistence: {
          read: async () => [],
          roster: saved,
          writeStartup: async () => {},
          write: async () => {},
          remove: async () => {},
          retain: async () => {},
          clear: async () => {},
          close: () => {},
        },
        prepared: true,
      },
    );
  // Window 2 still trusts A's list.
  let current: RelayEvent[] = [list, decided];
  const second = open(() => current);
  try {
    await second.restore();
    second.session.channels.ensureList();
    await vi.waitFor(() =>
      expect(second.session.live.snapshot().roster.state).toBe("verified"),
    );
    // Window 1 handed off and saved B's newer list with the metadata naming it.
    await saved.write(
      { relayAuthor: relay.pubkey, savedAt: Math.floor(Date.now() / 1000) },
      new Map([
        [
          channel,
          {
            events: [stepped(next, 1_700_000_400), naming(next, 1_700_000_300)],
            observedAt: Date.now(),
          },
        ],
      ]),
    );
    // Window 2 saves its own, older roster for the channel: A publishes
    // another list, which it takes.
    current = [stepped(authority, 1_700_000_150), decided];
    second.session.channels.refreshList?.();
    await new Promise((resolve) => setTimeout(resolve, 700));
  } finally {
    second.dispose();
  }
  const third = open(() => []);
  try {
    await third.restore();
    expect(third.session.channels.get?.(channel)).toMatchObject({
      cached: true,
      membershipAuthority: next.pubkey,
    });
  } finally {
    third.dispose();
  }
});

it("keeps a failed send when a replica read of the next authority tries to settle the hop after the writer's confirming read", async () => {
  const second = "55555555-5555-4555-8555-555555555555";
  const next = keypair(),
    otherAuthority = keypair(),
    otherNext = keypair();
  const meta = (id: string, key: ReturnType<typeof keypair>, at: number) =>
    metadata(relay, id, id, at, [
      ["private"],
      ["t", "stream"],
      ["membership_authority", key.pubkey],
    ]);
  const roster = (
    id: string,
    signer: ReturnType<typeof keypair>,
    at: number,
    options: { viewer?: boolean; next?: ReturnType<typeof keypair> } = {},
  ) =>
    signed(signer, {
      kind: 39002,
      content: "",
      created_at: at,
      tags: [
        ["d", id],
        ["t", "stream"],
        ["P", signer.pubkey],
        ["p", signer.pubkey, "", "owner"],
        ...(options.viewer === false
          ? []
          : [["p", viewer.pubkey, "", "member"]]),
        ...(options.next
          ? [["membership_authority", options.next.pubkey]]
          : []),
      ],
    });
  type Phase = "pre" | "post";
  let phase: Phase = "pre";
  const eventsFor = (strong: boolean): RelayEvent[] =>
    phase === "pre"
      ? [
          meta(channel, authority, 1_700_000_100),
          roster(channel, authority, 1_700_000_100),
          meta(second, otherAuthority, 1_700_000_100),
          roster(second, otherAuthority, 1_700_000_100),
        ]
      : [
          // The first channel: the writer has the handoff and the next
          // authority's list that restores the viewer; the replica has only the
          // handoff, which omits them.
          ...(strong
            ? [
                meta(channel, next, 1_700_000_300),
                roster(channel, next, 1_700_000_400),
              ]
            : [meta(channel, authority, 1_700_000_100)]),
          roster(channel, authority, 1_700_000_200, {
            viewer: false,
            next,
          }),
          // The second: also omitted, and its metadata names another authority.
          meta(second, otherNext, 1_700_000_300),
          roster(second, otherAuthority, 1_700_000_150, { viewer: false }),
        ];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let gated = false;
  const reads: { strong: boolean; authors: string[]; ids: string[] }[] = [];
  const records: OutgoingEvent[] = [
    strandedSend(),
    {
      event: message(viewer, second, "Never sent either", 1_700_000_000),
      delivery: "failed",
      error: "restricted: slow down",
    },
  ];
  let saved: readonly OutgoingEvent[] = records;
  let lagging = false;
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      membershipAuthority: true,
      media: () => undefined,
      query: async (filters) => {
        const strong = filters.some(
          (filter) => filter.consistency === "strong",
        );
        const follow = filters.find(
          (filter) => filter.kinds?.includes(39002) && !filter["#p"],
        );
        const ids = follow?.["#d"] ?? [];
        if (follow)
          reads.push({
            strong,
            authors: [...(follow.authors ?? [])],
            ids: [...ids],
          });
        // The second channel's background follow, answered late.
        if (gated && !strong && follow && ids.includes(second)) await gate;
        const all = eventsFor(strong);
        // A lagging replica scan lists nothing.
        if (
          lagging &&
          !strong &&
          filters.length === 1 &&
          filters.some((filter) => filter["#p"]?.includes(viewer.pubkey))
        )
          return [];
        return readerOf(() => all)(filters);
      },
      writer: {
        kinds: [9, 9007],
        sign: async (template) => signed(viewer, template),
        publish: async () => {},
      },
    },
    {
      outboxStorage: {
        load: () => saved,
        save: (next) => {
          saved = structuredClone(next);
        },
      },
    },
  );
  const channels = owner.session.channels;
  const sentIn = (id: string) =>
    saved.some((item) =>
      item.event.tags.some(([n, v]) => n === "h" && v === id),
    );
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(channels.list().channels).toHaveLength(2));
    // Both channels drop out of a lagging scan; the sweep keeps their sends.
    lagging = true;
    channels.refreshList?.();
    await vi.waitFor(() => expect(channels.list().channels).toHaveLength(0));
    for (let tick = 0; tick < 20; tick++) await flush();
    // The second channel's metadata now names another authority, and its
    // background follow is held.
    phase = "post";
    gated = true;
    await channels.resolve?.([second]);
    // Another scan: the sweep asks the writer about both channels.
    channels.refreshList?.();
    // The writer's confirming read of the first channel returned the handoff.
    await vi.waitFor(() =>
      expect(channels.membership?.(channel)?.signer).toBe(next.pubkey),
    );
    // While the sweep waits on the second channel's read, a replica read of
    // the next authority starts for the first. It has not seen the list that
    // restores the viewer.
    await channels.resolve?.([channel]);
    await flush();
    release();
    for (let tick = 0; tick < 40; tick++) await flush();
    expect(sentIn(channel)).toBe(true);
  } finally {
    release();
    owner.dispose();
  }
});

// The browser broker refuses a filter whose limit is over 500.
const strictBroker =
  (events: () => readonly RelayEvent[]) =>
  async (filters: readonly import("./events").ReadFilter[]) => {
    if (filters.some((filter) => (filter.limit ?? 0) > 500))
      throw new Error("HTTP 400: limit over 500");
    return readerOf(events)(filters);
  };
const hexKeys = (count: number, seed: string) =>
  Array.from({ length: count }, (_, index) =>
    `${seed}${index.toString(16)}`.padEnd(64, "0").slice(0, 64),
  );

it("counts members of many channels that follow an upgrade, each with hundreds of candidate owners, within the broker's limit", async () => {
  const ids = Array.from(
    { length: 10 },
    (_, index) =>
      `${String(index).padStart(8, "0")}-7777-4777-8777-777777777777`,
  );
  const owners = (index: number) => hexKeys(60, `a${index}`);
  const named = (id: string, key?: ReturnType<typeof keypair>) =>
    metadata(relay, id, id, key ? 1_700_000_300 : 1_700_000_100, [
      ["private"],
      ["t", "stream"],
      ...(key ? [["membership_authority", key.pubkey]] : []),
    ]);
  const rosterOf = (id: string, index: number, withViewer: boolean) =>
    signed(relay, {
      kind: 39002,
      content: "",
      created_at: 1_700_000_200,
      tags: [
        ["d", id],
        ["t", "stream"],
        ["P", owners(index)[0] ?? ""],
        ...owners(index).map((key) => ["p", key, "", "owner"]),
        ...(withViewer ? [["p", viewer.pubkey, "", "member"]] : []),
      ],
    });
  const keys = ids.map(() => keypair());
  let phase: "member" | "removed" | "upgraded" = "member";
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    membershipAuthority: true,
    media: () => undefined,
    query: strictBroker(() =>
      ids.flatMap((id, index) => [
        named(id, phase === "upgraded" ? keys[index] : undefined),
        rosterOf(id, index, phase === "member"),
      ]),
    ),
  });
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() =>
      expect(channels.list().channels).toHaveLength(ids.length),
    );
    // The relay removes the viewer: the channels drop out, their lists held.
    phase = "removed";
    channels.refreshList?.();
    await vi.waitFor(() => expect(channels.list().channels).toEqual([]));
    // Each channel's metadata now names an authority: the owners who could
    // have signed the upgrade are candidate signers too.
    phase = "upgraded";
    await channels.resolve?.(ids);
    const counted = await channels.readMemberCounts?.(ids);
    expect(counted?.failed).toEqual([]);
    expect(counted?.counts.size).toBe(ids.length);
  } finally {
    owner.dispose();
  }
});

it("refreshes one channel whose candidate signers outnumber a filter's limit", async () => {
  const promoted = keypair();
  // An owner whose key is the last of hundreds asked, so its list comes back
  // in a later part than the relay's older list.
  // Discovery sorts owner keys: a key that sorts after the generated ones is
  // asked in the last part.
  let last = keypair();
  while (last.pubkey < "c") last = keypair();
  const owners = [...hexKeys(599, "b"), last.pubkey];
  const list = (created_at: number, extra: readonly string[][] = []) =>
    signed(relay, {
      kind: 39002,
      content: "",
      created_at,
      tags: [
        ["d", channel],
        ["t", "stream"],
        ["P", owners[0] ?? ""],
        ...owners.map((key) => ["p", key, "", "owner"]),
        ["p", viewer.pubkey, "", "member"],
        ...extra,
      ],
    });
  const before = metadata(relay, channel, "decided", 1_700_000_050, [
    ["private"],
    ["t", "stream"],
  ]);
  const naming = metadata(relay, channel, "decided", 1_700_000_150, [
    ["private"],
    ["t", "stream"],
    ["membership_authority", promoted.pubkey],
  ]);
  let events: RelayEvent[] = [before, list(1_700_000_100)];
  const requests: string[][] = [];
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    membershipAuthority: true,
    media: () => undefined,
    query: async (filters) => {
      const answer = await strictBroker(() => events)(filters);
      if (
        filters.some((filter) => filter["#p"] && filter.kinds?.includes(39002))
      )
        requests.push(answer.map((event) => event.id));
      return answer;
    },
  });
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(channels.list().channels).toHaveLength(1));
    // The metadata now names a key, but its upgrade isn't published yet: every
    // owner could sign it, so all are asked.
    events = [naming, list(1_700_000_100)];
    await channels.resolve?.([channel], { consistency: "strong" });
    // Let the follows that lookup started finish before the upgrade exists.
    for (let tick = 0; tick < 30; tick++) await flush();
    // The last owner upgrades the channel to that key.
    events = [
      naming,
      list(1_700_000_100),
      signed(last, {
        kind: 39002,
        content: "",
        created_at: 1_700_000_500,
        tags: list(1, [["membership_authority", promoted.pubkey]]).tags,
      }),
    ];
    // The relay's older list is in an earlier part, the upgrade in a later
    // one; the refresh ended on the upgrade, and says so.
    const upgrade = events[2] as RelayEvent;
    const before2 = requests.length;
    await expect(
      channels.refreshRoster?.(channel, { consistency: "strong" }),
    ).resolves.toBe(true);
    // The two lists really came in different requests, the upgrade last.
    const parts = requests.slice(before2);
    const older = parts.findIndex((ids) =>
      ids.includes((events[1] as RelayEvent).id),
    );
    const later = parts.findIndex((ids) => ids.includes(upgrade.id));
    expect(older).toBeGreaterThanOrEqual(0);
    expect(later).toBeGreaterThan(older);
    await vi.waitFor(() =>
      expect(channels.get?.(channel)?.membershipAuthority).toBe(
        promoted.pubkey,
      ),
    );
  } finally {
    owner.dispose();
  }
});

it("keeps a failed send when the chain moves while the writer's confirming read is in flight, though that read asked the new signer", async () => {
  const outgoing = keypair();
  // B (outgoing) handed the channel to A (authority); A hands it back to B,
  // dropping the viewer, and B restores them, all after the read began.
  const first = stepped(outgoing, 1_700_000_100);
  const toA = stepped(outgoing, 1_700_000_200, {
    extra: [["membership_authority", authority.pubkey]],
  });
  const toB = stepped(authority, 1_700_000_300, {
    extra: [["membership_authority", outgoing.pubkey]],
    members: [],
  });
  const restored = stepped(outgoing, 1_700_000_400);
  type Stage = "b" | "a" | "back";
  let stage: Stage = "b";
  const serve = (strong: boolean): RelayEvent[] =>
    stage === "b"
      ? [naming(outgoing, 1_700_000_100), first]
      : stage === "a"
        ? [naming(authority, 1_700_000_200), toA]
        : [
            naming(outgoing, 1_700_000_300),
            toA,
            toB,
            ...(strong ? [restored] : []),
          ];
  let lagging = false;
  let armed = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reading!: () => void;
  const readStarted = new Promise<void>((resolve) => {
    reading = resolve;
  });
  let live: LiveCallbacks | undefined;
  const outbox = outboxOf(strandedSend());
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      membershipAuthority: true,
      media: () => undefined,
      subscribe(callbacks) {
        live = callbacks;
        return { update() {}, prioritize() {}, retry() {}, dispose() {} };
      },
      query: async (filters) => {
        const strong = filters.some(
          (filter) => filter.consistency === "strong",
        );
        const follow = filters.some(
          (filter) => filter.kinds?.includes(39002) && !filter["#p"],
        );
        if (
          lagging &&
          !strong &&
          filters.length === 1 &&
          filters.some((filter) => filter["#p"]?.includes(viewer.pubkey))
        )
          return [];
        // The writer's confirming read: its answer is what the relay held
        // when it began, however long it takes to arrive.
        const captured = readerOf(() => serve(strong))(filters);
        if (armed && strong && follow) {
          armed = false;
          const answer = await captured;
          reading();
          await gate;
          return answer;
        }
        return captured;
      },
      writer: {
        kinds: [9, 9007],
        sign: async (template) => signed(viewer, template),
        publish: async () => {},
      },
    },
    { outboxStorage: outbox.storage },
  );
  const channels = owner.session.channels;
  try {
    assert(live);
    live.state({ status: "connected", routes: [] });
    channels.ensureList();
    await vi.waitFor(() => expect(channels.list().channels).toHaveLength(1));
    // B hands off to A; A hasn't published. The channel settles on A, holding
    // B's handoff.
    stage = "a";
    await channels.resolve?.([channel], { consistency: "strong" });
    await vi.waitFor(() =>
      expect(channels.membership?.(channel)).toEqual({
        signer: authority.pubkey,
        status: "settled",
      }),
    );
    // A lagging scan drops the channel; the writer's cleanup asks both keys.
    lagging = true;
    armed = true;
    channels.refreshList?.();
    await readStarted;
    // While that read is out, A's handoff to B and the metadata naming B
    // arrive live.
    stage = "back";
    live.receive([naming(outgoing, 1_700_000_300), toB]);
    await vi.waitFor(() =>
      expect(channels.membership?.(channel)?.signer).toBe(outgoing.pubkey),
    );
    release();
    for (let tick = 0; tick < 40; tick++) await flush();
    // The read's answer predates the handoff: the hop to B is still owed, and
    // asked of the writer, which holds B's restoring list.
    expect(owner.session.outbox?.snapshot()).toMatchObject([
      { delivery: "failed" },
    ]);
    expect(outbox.records()).toHaveLength(1);
    // Nothing was decided from that answer: the next refresh follows the hop
    // and lists the channel again, with B's list restoring the viewer.
    channels.refreshList?.({ consistency: "strong" });
    await vi.waitFor(() =>
      expect(channels.membership?.(channel)).toEqual({
        signer: outgoing.pubkey,
        status: "settled",
      }),
    );
    await vi.waitFor(() => expect(channels.list().channels).toHaveLength(1));
    expect(outbox.records()).toHaveLength(1);
  } finally {
    release();
    owner.dispose();
  }
});

it("keeps a failed send when the list that would restore the viewer is returned but discovery can't take it", async () => {
  const next = keypair();
  const outbox = outboxOf(strandedSend());
  const handoff = stepped(authority, 1_700_000_200, {
    extra: [["membership_authority", next.pubkey]],
    members: [],
  });
  // B's list restores the viewer, and is larger than discovery has room for.
  const restored = stepped(next, 1_700_000_400, {
    members: [viewer.pubkey, ...hexKeys(300, "d")],
  });
  let lagging = false;
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      membershipAuthority: true,
      media: () => undefined,
      query: async (filters) => {
        const strong = filters.some(
          (filter) => filter.consistency === "strong",
        );
        if (
          lagging &&
          !strong &&
          filters.length === 1 &&
          filters.some((filter) => filter["#p"]?.includes(viewer.pubkey))
        )
          return [];
        return readerOf(() =>
          lagging
            ? [naming(next, 1_700_000_300), handoff, restored]
            : [list, decided],
        )(filters);
      },
      writer: {
        kinds: [9, 9007],
        sign: async (template) => signed(viewer, template),
        publish: async () => {},
      },
    },
    { outboxStorage: outbox.storage, maxDiscoveryBytes: 8000 },
  );
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(channels.list().channels).toHaveLength(1));
    lagging = true;
    channels.refreshList?.();
    for (let tick = 0; tick < 40; tick++) await flush();
    // The writer's answer carried the list that restores the viewer, but
    // discovery kept A's handoff, which omits them: nothing was decided.
    expect(channels.membership?.(channel)?.status).toBe("transition");
    expect(owner.session.outbox?.snapshot()).toMatchObject([
      { delivery: "failed" },
    ]);
    expect(outbox.records()).toHaveLength(1);
  } finally {
    owner.dispose();
  }
});

// Round 8: nothing decides from a returned event. A decision reads discovery's
// state after the response was applied; newer evidence discovery rejected
// makes it inconclusive, and an inconclusive decision keeps or defers.

const COMMUNITY = "55555555-5555-4555-8555-555555555555";
const OTHER_COMMUNITY = "66666666-6666-4666-8666-666666666666";
const inCommunity = (
  signer: ReturnType<typeof keypair>,
  created_at: number,
  community: string,
  members: readonly string[] = [viewer.pubkey],
): RelayEvent =>
  signed(signer, {
    kind: 39002,
    content: "",
    created_at,
    tags: [
      ["d", channel],
      ["t", "stream"],
      ["P", authority.pubkey],
      ["community", community],
      ["p", authority.pubkey, "", "owner"],
      ...members.map((key) => ["p", key, "", "member"]),
    ],
  });
const communityMetadata = (created_at: number) =>
  metadata(relay, channel, "decided", created_at, [
    ["private"],
    ["t", "stream"],
    ["membership_authority", authority.pubkey],
    ["community", COMMUNITY],
  ]);

it("keeps a failed send when the metadata the writer returned, naming another authority, is rejected", async () => {
  const promoted = keypair();
  const outbox = outboxOf(strandedSend());
  const plain = metadata(relay, channel, "decided", 1_700_000_050, [
    ["private"],
    ["t", "stream"],
  ]);
  const relayList = (created_at: number, withViewer: boolean) =>
    signed(relay, {
      kind: 39002,
      content: "",
      created_at,
      tags: [
        ["d", channel],
        ["t", "stream"],
        ["P", authority.pubkey],
        ["p", authority.pubkey, "", "owner"],
        ...(withViewer ? [["p", viewer.pubkey, "", "member"]] : []),
      ],
    });
  // The upgrade's metadata names a key, and is too big for discovery's room.
  const upgraded = metadata(relay, channel, "decided", 1_700_000_300, [
    ["private"],
    ["t", "stream"],
    ["membership_authority", promoted.pubkey],
    ...Array.from({ length: 120 }, (_, index) => [
      "x",
      `${index}`.padEnd(100, "y"),
    ]),
  ]);
  let removed = false;
  let live: LiveCallbacks | undefined;
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      membershipAuthority: true,
      media: () => undefined,
      subscribe(callbacks) {
        live = callbacks;
        return { update() {}, prioritize() {}, retry() {}, dispose() {} };
      },
      query: async (filters) => {
        const strong = filters.some(
          (filter) => filter.consistency === "strong",
        );
        return readerOf(() =>
          !removed
            ? [plain, relayList(1_700_000_100, true)]
            : strong
              ? [upgraded]
              : [plain],
        )(filters);
      },
      writer: {
        kinds: [9, 9007],
        sign: async (template) => signed(viewer, template),
        publish: async () => {},
      },
    },
    { outboxStorage: outbox.storage, maxDiscoveryBytes: 8000 },
  );
  const channels = owner.session.channels;
  try {
    assert(live);
    live.state({ status: "connected", routes: [] });
    channels.ensureList();
    await vi.waitFor(() => expect(channels.list().channels).toHaveLength(1));
    // The relay removes the viewer from the relay-held channel.
    removed = true;
    live.receive([relayList(1_700_000_150, false)]);
    await vi.waitFor(() => expect(channels.list().channels).toEqual([]));
    channels.refreshList?.();
    for (let tick = 0; tick < 40; tick++) await flush();
    // The writer's answer named an authority discovery couldn't take in:
    // whether the viewer is listed is unknown, not no.
    expect(channels.membership?.(channel)?.status).toBe("transition");
    expect(owner.session.outbox?.snapshot()).toMatchObject([
      { delivery: "failed" },
    ]);
    expect(outbox.records()).toHaveLength(1);
  } finally {
    owner.dispose();
  }
});

it("reads the authority's whole list before judging a restored send, though only the metadata was asked first", async () => {
  const next = keypair();
  const outbox = outboxOf(strandedSend());
  const handoff = stepped(authority, 1_700_000_200, {
    extra: [["membership_authority", next.pubkey]],
    members: [],
  });
  let stage: "pre" | "post" = "pre";
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      membershipAuthority: true,
      media: () => undefined,
      query: async (filters) => {
        const events =
          stage === "pre"
            ? [decided]
            : [
                naming(next, 1_700_000_300),
                handoff,
                stepped(next, 1_700_000_400),
              ];
        const answer = await readerOf(() => events)(filters);
        // The first thing the writer is asked is the metadata, which names
        // the authority; the authority hands off right after.
        if (
          stage === "pre" &&
          filters.some(
            (filter) =>
              filter.kinds?.includes(39000) && filter.consistency === "strong",
          )
        )
          stage = "post";
        return answer;
      },
      writer: {
        kinds: [9, 9007],
        sign: async (template) => signed(viewer, template),
        publish: async () => {},
      },
    },
    { outboxStorage: outbox.storage },
  );
  try {
    owner.session.channels.ensureList();
    await vi.waitFor(() => expect(stage).toBe("post"));
    for (let tick = 0; tick < 40; tick++) await flush();
    expect(owner.session.outbox?.snapshot()).toMatchObject([
      { delivery: "failed" },
    ]);
    expect(outbox.records()).toHaveLength(1);
  } finally {
    owner.dispose();
  }
});

it("keeps a saved row when a roster discovery rejects would have removed the viewer", async () => {
  const meta = communityMetadata(1_700_000_050);
  const saved = writableRoster(relay.pubkey, [
    inCommunity(authority, 1_700_000_100, COMMUNITY),
    meta,
  ]);
  let live: LiveCallbacks | undefined;
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      membershipAuthority: true,
      media: () => undefined,
      subscribe(callbacks) {
        live = callbacks;
        return { update() {}, prioritize() {}, retry() {}, dispose() {} };
      },
      query: readerOf(() => [
        meta,
        inCommunity(authority, 1_700_000_100, COMMUNITY),
      ]),
    },
    {
      persistence: {
        read: async () => [],
        roster: saved,
        writeStartup: async () => {},
        write: async () => {},
        remove: async () => {},
        retain: async () => {},
        clear: async () => {},
        close: () => {},
      },
      prepared: true,
    },
  );
  try {
    assert(live);
    live.state({ status: "connected", routes: [] });
    await owner.restore();
    owner.session.channels.ensureList();
    await vi.waitFor(() =>
      expect(owner.session.channels.list().channels).toHaveLength(1),
    );
    // A newer list from the right signer, without the viewer, for another
    // community: discovery rejects it.
    live.receive([inCommunity(authority, 1_700_000_200, OTHER_COMMUNITY, [])]);
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(owner.session.channels.list().channels).toHaveLength(1);
    // And nothing signed was saved from it.
    const row = (await saved.read(relay.pubkey, 0)) as RelayEvent[] | undefined;
    expect(row?.some((event) => event.kind === 39002)).toBe(true);
  } finally {
    owner.dispose();
  }
});

it("refuses a write on a roster discovery rejected, though an older held one lists the viewer", async () => {
  const meta = communityMetadata(1_700_000_050);
  let rejected = false;
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      membershipAuthority: true,
      media: () => undefined,
      query: async (filters) =>
        readerOf(() => [
          meta,
          rejected
            ? inCommunity(authority, 1_700_000_200, OTHER_COMMUNITY)
            : inCommunity(authority, 1_700_000_100, COMMUNITY),
        ])(filters),
      writer: {
        kinds: [9, 9007],
        sign: async (template) => signed(viewer, template),
        publish: async () => {},
      },
    },
    { outboxStorage: { load: () => [], save: () => {} } },
  );
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(channels.list().channels).toHaveLength(1));
    rejected = true;
    await expect(
      owner.session.channelWrites.refreshMembership(channel),
    ).rejects.toThrow(/Could not refresh channel membership/);
  } finally {
    owner.dispose();
  }
});

it("won't send a mention on a roster discovery rejected, though an older held one lists the recipient", async () => {
  const meta = communityMetadata(1_700_000_050);
  const person = keypair();
  let rejected = false;
  const publish = vi.fn(async () => {});
  const members = [viewer.pubkey, person.pubkey];
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      membershipAuthority: true,
      media: () => undefined,
      query: async (filters) =>
        readerOf(() => [
          meta,
          rejected
            ? inCommunity(authority, 1_700_000_200, OTHER_COMMUNITY, members)
            : inCommunity(authority, 1_700_000_100, COMMUNITY, members),
        ])(filters),
      writer: {
        kinds: [9, 9007],
        sign: async (template) => signed(viewer, template),
        publish,
      },
    },
    { outboxStorage: { load: () => [], save: () => {} } },
  );
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(channels.list().channels).toHaveLength(1));
    rejected = true;
    owner.session.outbox?.send({
      kind: 9,
      content: "hello",
      tags: [
        ["h", channel],
        ["p", person.pubkey],
      ],
    });
    for (let tick = 0; tick < 30; tick++) await flush();
    expect(publish).not.toHaveBeenCalled();
    expect(owner.session.outbox?.snapshot()).toMatchObject([
      { delivery: "failed" },
    ]);
  } finally {
    owner.dispose();
  }
});

// Round 9: a refusal is state. When discovery won't take newer metadata or a
// newer roster, the channel is in transition, whatever else is known of it.

it("keeps a restored send when the first writer answer's metadata is refused for room, though no chain was known", async () => {
  const promoted = keypair();
  const outbox = outboxOf(strandedSend());
  // The metadata naming an authority is bigger than discovery has room for.
  const big = metadata(relay, channel, "decided", 1_700_000_300, [
    ["private"],
    ["t", "stream"],
    ["membership_authority", promoted.pubkey],
    ...Array.from({ length: 80 }, (_, index) => [
      "x",
      `${index}`.padEnd(80, "y"),
    ]),
  ]);
  // The authority's list restores the viewer, but only the relay's lists were
  // asked for.
  const restored = stepped(promoted, 1_700_000_400);
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      membershipAuthority: true,
      media: () => undefined,
      query: async (filters) => {
        const strong = filters.some(
          (filter) => filter.consistency === "strong",
        );
        return readerOf(() => (strong ? [big, restored] : []))(filters);
      },
      writer: {
        kinds: [9, 9007],
        sign: async (template) => signed(viewer, template),
        publish: async () => {},
      },
    },
    { outboxStorage: outbox.storage, maxDiscoveryBytes: 3000 },
  );
  try {
    owner.session.channels.ensureList();
    for (let tick = 0; tick < 40; tick++) await flush();
    expect(owner.session.channels.membership?.(channel)?.status).toBe(
      "transition",
    );
    expect(owner.session.outbox?.snapshot()).toMatchObject([
      { delivery: "failed" },
    ]);
    expect(outbox.records()).toHaveLength(1);
  } finally {
    owner.dispose();
  }
});

it("keeps a saved channel when an exact lookup's metadata is refused for room, though no list came back", async () => {
  const promoted = keypair();
  const meta = communityMetadata(1_700_000_050);
  const saved = writableRoster(relay.pubkey, [
    inCommunity(authority, 1_700_000_100, COMMUNITY),
    meta,
  ]);
  const big = metadata(relay, channel, "decided", 1_700_000_300, [
    ["private"],
    ["t", "stream"],
    ["membership_authority", promoted.pubkey],
    ["community", COMMUNITY],
    ...Array.from({ length: 80 }, (_, index) => [
      "x",
      `${index}`.padEnd(80, "y"),
    ]),
  ]);
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      membershipAuthority: true,
      media: () => undefined,
      query: readerOf(() => [big]),
    },
    {
      persistence: {
        read: async () => [],
        roster: saved,
        writeStartup: async () => {},
        write: async () => {},
        remove: async () => {},
        retain: async () => {},
        clear: async () => {},
        close: () => {},
      },
      prepared: true,
      maxDiscoveryBytes: 3000,
    },
  );
  try {
    await owner.restore();
    expect(owner.session.channels.get?.(channel)).toMatchObject({
      cached: true,
    });
    await owner.session.channels
      .resolve?.([channel], { consistency: "strong" })
      .catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 700));
    // The lookup returned metadata discovery wouldn't take and no list: that
    // is not the viewer's removal.
    expect(owner.session.channels.get?.(channel)).toBeDefined();
    const row = (await saved.read(relay.pubkey, 0)) as RelayEvent[] | undefined;
    expect(row?.some((event) => event.kind === 39002)).toBe(true);
  } finally {
    owner.dispose();
  }
});

it("keeps the failed send of a channel whose joined writer read failed, though a read of another channel in the same sweep succeeded", async () => {
  const first = "88888888-8888-4888-8888-888888888888";
  const second = "99999999-9999-4999-8999-999999999999";
  const strand = (id: string, text: string): OutgoingEvent => ({
    event: message(viewer, id, text, 1_700_000_000),
    delivery: "failed",
    error: "restricted: slow down",
  });
  let records: readonly OutgoingEvent[] = [
    strand(first, "First"),
    strand(second, "Second"),
  ];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const metadataOf = (
    filters: readonly import("./events").ReadFilter[],
    id: string,
  ) =>
    filters.some(
      (filter) => filter.kinds?.includes(39000) && filter["#d"]?.includes(id),
    );
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      membershipAuthority: true,
      media: () => undefined,
      query: async (filters) => {
        // Another caller's strong read of the first channel is in flight and
        // fails once the sweep has joined it.
        if (metadataOf(filters, first)) {
          await gate;
          throw new Error("offline");
        }
        if (metadataOf(filters, second)) release();
        return [];
      },
      writer: {
        kinds: [9, 9007],
        sign: async (template) => signed(viewer, template),
        publish: async () => {},
      },
    },
    {
      outboxStorage: {
        load: () => records,
        save: (saved: readonly OutgoingEvent[]) => {
          records = structuredClone(saved);
        },
      },
    },
  );
  try {
    const shared = owner.session.channels
      .settleMembership?.([first], { consistency: "strong" })
      .catch(() => {});
    owner.session.channels.ensureList();
    for (let tick = 0; tick < 60; tick++) await flush();
    await shared;
    for (let tick = 0; tick < 20; tick++) await flush();
    // The second channel came back empty and the relay's own list doesn't list
    // the viewer, so its send goes; nothing confirmed the first channel's
    // metadata was absent, so its send stays.
    expect(records.map((record) => record.event.tags[0]?.[1])).toEqual([first]);
  } finally {
    owner.dispose();
  }
});
