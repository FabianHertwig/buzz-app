import { expect, it, vi } from "vitest";
import { createMemberAdministration } from "../channel-members/administration";
import { createChannelDetails } from "./channel-details";
import {
  ChannelLifecycleStale,
  ChannelLifecycleUnconfirmed,
  createChannelLifecycle,
} from "./channel-lifecycle";
import type { ReadFilter, RelayEvent } from "./events";
import { matchesEvent } from "./projection";
import { ReadError } from "./errors";
import { MEMBERSHIP_UNCONFIRMED } from "./held-answer";
import { createRelaySession } from "./session";
import { flush, keypair, metadata, signed } from "./testing";

const viewer = keypair(),
  relay = keypair(),
  authority = keypair();
const id = "44444444-4444-4444-8444-444444444444";

/** A NIP-MA channel: relay metadata and admins, the authority's roster. */
const events: RelayEvent[] = [
  signed(relay, {
    kind: 39000,
    content: "",
    tags: [
      ["d", id],
      ["t", "stream"],
      ["name", "decided"],
      ["private"],
      ["membership_authority", authority.pubkey],
    ],
  }),
  signed(relay, {
    kind: 39001,
    content: "",
    tags: [
      ["d", id],
      ["p", authority.pubkey, "owner"],
      ["p", viewer.pubkey, "admin"],
    ],
  }),
  signed(authority, {
    kind: 39002,
    content: "",
    created_at: 1_700_000_100,
    tags: [
      ["d", id],
      ["t", "stream"],
      ["P", authority.pubkey],
      ["valid_until", "1700003700"],
      ["p", authority.pubkey, "", "owner"],
      ["p", viewer.pubkey, "", "admin"],
    ],
  }),
];
/** A relay that serves what each filter's `authors` names, as relays do. */
const serving = (served: readonly RelayEvent[]) => ({
  async read(filters: readonly ReadFilter[]) {
    return served.filter((event) =>
      filters.some(
        (filter) =>
          filter.kinds?.includes(event.kind) &&
          (!filter.authors || filter.authors.includes(event.pubkey)) &&
          (!filter["#p"] ||
            event.tags.some(
              ([name, value]) =>
                name === "p" && filter["#p"]?.includes(value ?? ""),
            )),
      ),
    );
  },
});
const reader = serving(events);
const writer = {
  sign: async () => {
    throw new Error("unused");
  },
  publish: async () => {},
};
const common = {
  reader,
  viewer: viewer.pubkey,
  relayAuthor: relay.pubkey,
  rosterAuthors: async (channel: string) => [
    channel === id ? authority.pubkey : relay.pubkey,
  ],
  canAccess: () => true,
  acceptDiscovery: () => {},
};

it("reads channel actions, details and roles from the authority's roster", async () => {
  const lifecycle = createChannelLifecycle({
    ...common,
    writer,
    removed: () => {},
  }).capability;
  await expect(lifecycle.load(id)).resolves.toMatchObject({
    channelId: id,
    canLeave: true,
  });

  const details = createChannelDetails({ ...common, writer }).capability;
  await expect(details.load(id)).resolves.toBeDefined();

  const admin = createMemberAdministration({ ...common }).capability;
  await admin.refresh(id);
  expect(admin.snapshot(id)).toMatchObject({
    status: "ready",
    authority: {
      roles: { [authority.pubkey]: "owner", [viewer.pubkey]: "admin" },
    },
  });

  // The authority demoted the viewer; the relay has not yet regenerated its
  // admin list, which still names them. Elevated roles count only where the
  // two agree, as in member administration: no controls from either, until a
  // read finds them consistent.
  const [metadataEvent, admins, roster] = events as [
    RelayEvent,
    RelayEvent,
    RelayEvent,
  ];
  const demoted = serving([
    metadataEvent,
    admins,
    signed(authority, {
      kind: 39002,
      content: "",
      created_at: 1_700_000_200,
      tags: roster.tags.map((tag) =>
        tag[1] === viewer.pubkey ? ["p", viewer.pubkey, "", "member"] : tag,
      ),
    }),
  ]);
  const stale = { ...common, reader: demoted };
  await expect(
    createChannelLifecycle({
      ...stale,
      writer,
      removed: () => {},
    }).capability.load(id),
  ).rejects.toThrow(/inconsistent/);
  await expect(
    createChannelDetails({ ...stale, writer }).capability.load(id),
  ).rejects.toThrow(/inconsistent/);
});

it("keeps a join unconfirmed until the next authority lists the viewer, though the session still holds the old authority's list naming them", async () => {
  const next = keypair();
  const open = (key: ReturnType<typeof keypair>, created_at: number) =>
    metadata(relay, id, "open", created_at, [
      ["public"],
      ["t", "stream"],
      ["membership_authority", key.pubkey],
    ]);
  const roster = (
    signer: ReturnType<typeof keypair>,
    created_at: number,
    withViewer: boolean,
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
        ...(withViewer ? [["p", viewer.pubkey, "", "member"]] : []),
      ],
    });
  // The session settled on the old authority and holds its list, which names
  // the viewer. The channel has since handed off, and the next authority's
  // newer list omits the viewer; the session missed both. A replica still shows
  // what the session holds, and the old authority's retained list still names
  // the viewer, so a viewer-scoped read returns only that.
  const handoff = roster(authority, 1_700_000_100, true);
  const replica: RelayEvent[] = [open(authority, 1_700_000_050), handoff];
  let writer: RelayEvent[] = [
    open(next, 1_700_000_300),
    handoff,
    roster(next, 1_700_000_400, false),
  ];
  // What discovery would hold: the metadata's signer, and the list taken.
  let signer = authority.pubkey;
  let taken: RelayEvent = handoff;
  const held = () =>
    signer === taken.pubkey
      ? { status: "settled" as const, authors: [signer], roster: taken }
      : {
          status: "transition" as const,
          authors: [signer, taken.pubkey],
          roster: undefined,
        };
  const acceptDiscovery = (accepted: readonly RelayEvent[]) => {
    for (const event of accepted) {
      if (event.kind === 39000)
        signer =
          event.tags.find(([name]) => name === "membership_authority")?.[1] ??
          signer;
      else if (event.created_at > taken.created_at) taken = event;
    }
  };
  const sign = vi.fn(async (template: Parameters<typeof signed>[1]) =>
    signed(viewer, template),
  );
  // The relay stores the request; the lists change only when the next
  // authority decides it.
  const publish = vi.fn(async () => {});
  const lifecycle = createChannelLifecycle({
    ...common,
    reader: {
      read: (filters) =>
        serving(
          filters.some((filter) => filter.consistency === "strong")
            ? writer
            : replica,
        ).read(filters),
    },
    held,
    rosterAuthors: async () => held().authors,
    acceptDiscovery,
    writer: { sign, publish },
    removed: () => {},
  }).capability;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const stored = expect(lifecycle.run("join", id)).rejects.toBeInstanceOf(
      ChannelLifecycleUnconfirmed,
    );
    await vi.advanceTimersByTimeAsync(2500);
    await stored;
    expect(publish).toHaveBeenCalledOnce();
    // The next authority lists the viewer: the same join now confirms.
    writer = [
      open(next, 1_700_000_300),
      handoff,
      roster(next, 1_700_000_500, true),
    ];
    const confirmed = lifecycle.run("join", id);
    await vi.advanceTimersByTimeAsync(2500);
    await confirmed;
    expect(publish).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it("offers no Archive once the next authority demotes the viewer, though a replica and the held list still show them an admin, and refuses a confirm without publishing", async () => {
  const next = keypair();
  const stream = (key: ReturnType<typeof keypair>, created_at: number) =>
    metadata(relay, id, "decided", created_at, [
      ["private"],
      ["t", "stream"],
      ["membership_authority", key.pubkey],
    ]);
  const admins = (role: string, created_at: number) =>
    signed(relay, {
      kind: 39001,
      content: "",
      created_at,
      tags: [
        ["d", id],
        ["p", authority.pubkey, "owner"],
        ...(role === "admin" ? [["p", viewer.pubkey, role]] : []),
      ],
    });
  const roster = (
    signer: ReturnType<typeof keypair>,
    created_at: number,
    role: string,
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
        ["p", viewer.pubkey, "", role],
      ],
    });
  // What the session holds, and what a replica serves: the old authority's
  // list, which names the viewer an admin.
  const handoff = roster(authority, 1_700_000_100, "admin");
  const replica = [
    stream(authority, 1_700_000_050),
    admins("admin", 1),
    handoff,
  ];
  // The writer has the next authority's newer list, which demotes the viewer.
  const writer = [
    stream(next, 1_700_000_300),
    admins("member", 2),
    handoff,
    roster(next, 1_700_000_400, "member"),
  ];
  let signer = authority.pubkey;
  let taken: RelayEvent = handoff;
  const held = () =>
    signer === taken.pubkey
      ? { status: "settled" as const, authors: [signer], roster: taken }
      : {
          status: "transition" as const,
          authors: [signer, taken.pubkey],
          roster: undefined,
        };
  const acceptDiscovery = (accepted: readonly RelayEvent[]) => {
    for (const event of accepted) {
      if (event.kind === 39000)
        signer =
          event.tags.find(([name]) => name === "membership_authority")?.[1] ??
          signer;
      else if (event.kind === 39002 && event.created_at > taken.created_at)
        taken = event;
    }
  };
  const sign = vi.fn(async (template: Parameters<typeof signed>[1]) =>
    signed(viewer, template),
  );
  const publish = vi.fn(async () => {});
  const lifecycle = createChannelLifecycle({
    ...common,
    reader: {
      read: (filters) =>
        serving(
          filters.every((filter) => filter.consistency === "strong")
            ? writer
            : replica,
        ).read(filters),
    },
    held,
    rosterAuthors: async () => held().authors,
    acceptDiscovery,
    writer: { sign, publish },
    removed: () => {},
  }).capability;
  // The next authority's list is the one that counts: no Archive is offered.
  await expect(lifecycle.load(id)).resolves.toMatchObject({
    canArchive: false,
  });
  // A confirm is refused for the viewer to refresh, and nothing is sent.
  await expect(lifecycle.run("archive", id)).rejects.toBeInstanceOf(
    ChannelLifecycleStale,
  );
  expect(sign).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
});

it.each([
  ["a relay serving only the current list", false],
  ["a relay that keeps the older list too", true],
])(
  "decides nothing from an older list than the read returned, after a missed A to B to A handoff, on %s",
  async (_name, keepsOld) => {
    const next = keypair();
    const stream = (created_at: number) =>
      metadata(relay, id, "decided", created_at, [
        ["private"],
        ["t", "stream"],
        ["membership_authority", authority.pubkey],
      ]);
    const roster = (
      signer: ReturnType<typeof keypair>,
      created_at: number,
      role: string,
      extra: readonly string[][] = [],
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
          ["p", viewer.pubkey, "", role],
          ...extra,
        ],
      });
    const admins = signed(relay, {
      kind: 39001,
      content: "",
      tags: [
        ["d", id],
        ["p", authority.pubkey, "owner"],
        ["p", viewer.pubkey, "admin"],
      ],
    });
    // The session settles on the first authority, whose list names the viewer
    // an admin. The channel then goes to a second authority and back, unseen:
    // the list the relay now serves as current is the second authority's
    // handoff back, which demotes the viewer. The first authority hasn't
    // published again, and discovery does not take a list its chain never
    // reached.
    const first = roster(authority, 1_700_000_100, "admin");
    let served: RelayEvent[] = [stream(1_700_000_050), admins, first];
    const second = roster(next, 1_700_000_400, "member", [
      ["membership_authority", authority.pubkey],
    ]);
    const sign = vi.fn(async (template: Parameters<typeof signed>[1]) =>
      signed(viewer, template),
    );
    const publish = vi.fn(async () => {});
    const owner = createRelaySession({
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      membershipAuthority: true,
      media: () => undefined,
      channelLifecycle: { sign, publish },
      query: async (filters) =>
        filters.flatMap((filter) =>
          served
            .filter((event) => matchesEvent(event, filter))
            .slice(0, filter.limit),
        ),
    });
    const channels = owner.session.channels;
    const lifecycle = owner.session.channelLifecycle;
    try {
      channels.ensureList();
      await vi.waitFor(() => expect(channels.list().channels).toHaveLength(1));
      served = [
        stream(1_700_000_300),
        admins,
        ...(keepsOld ? [second, first] : [second]),
      ];
      // Discovery holds the first list; the read returned a newer one it did not
      // take. Nothing is decided from the older list.
      await expect(lifecycle?.load(id)).rejects.toBeInstanceOf(
        ChannelLifecycleStale,
      );
      await expect(lifecycle?.run("archive", id)).rejects.toBeInstanceOf(
        ChannelLifecycleStale,
      );
      expect(publish).not.toHaveBeenCalled();
    } finally {
      owner.dispose();
    }
  },
);

it("fails an action as stale, so Refresh channels is offered, while a handoff is unresolved", async () => {
  const sign = vi.fn(async (template: Parameters<typeof signed>[1]) =>
    signed(viewer, template),
  );
  const publish = vi.fn(async () => {});
  const lifecycle = createChannelLifecycle({
    ...common,
    rosterAuthors: async () => {
      throw new Error(MEMBERSHIP_UNCONFIRMED);
    },
    writer: { sign, publish },
    removed: () => {},
  }).capability;
  await expect(lifecycle.run("archive", id)).rejects.toThrow(
    new ChannelLifecycleStale(MEMBERSHIP_UNCONFIRMED),
  );
  await expect(lifecycle.run("archive", id)).rejects.toBeInstanceOf(
    ChannelLifecycleStale,
  );
  expect(publish).not.toHaveBeenCalled();
});

it("fails an action as stale while the session can't settle a handoff", async () => {
  const next = keypair();
  const channel = handoff(next);
  let served: RelayEvent[] = channel.before;
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    membershipAuthority: true,
    media: () => undefined,
    channelLifecycle: writer,
    query: async (filters) =>
      filters.flatMap((filter) =>
        served
          .filter((event) => matchesEvent(event, filter))
          .slice(0, filter.limit),
      ),
  });
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(channels.list().channels).toHaveLength(1));
    // The metadata names the next authority, but no list hands the channel to
    // it yet, so there is no signer to ask.
    served = [
      channel.meta(1_700_000_300, next.pubkey),
      ...channel.before.slice(1),
    ];
    await channels.resolve?.([id], { consistency: "strong" });
    expect(channels.membership?.(id)?.status).toBe("transition");
    await expect(
      owner.session.channelLifecycle?.load(id),
    ).rejects.toBeInstanceOf(ChannelLifecycleStale);
  } finally {
    owner.dispose();
  }
});

it("keeps checking a sent join while a handoff is unresolved", async () => {
  let published = false;
  let unresolved = 2;
  const open = metadata(relay, id, "open", 1_700_000_050, [
    ["public"],
    ["t", "stream"],
    ["membership_authority", authority.pubkey],
  ]);
  const lifecycle = createChannelLifecycle({
    ...common,
    reader: {
      read: (filters) =>
        serving(published ? [open, events[2] as RelayEvent] : [open]).read(
          filters,
        ),
    },
    rosterAuthors: async () => {
      if (published && unresolved-- > 0)
        throw new Error(MEMBERSHIP_UNCONFIRMED);
      return [authority.pubkey];
    },
    writer: {
      sign: async (template) => signed(viewer, template),
      publish: async () => {
        published = true;
      },
    },
    removed: () => {},
  }).capability;
  await expect(lifecycle.run("join", id)).resolves.toBeUndefined();
}, 20_000);

// Someone joins while a rename's confirming read is in flight, so the live list
// arrives before the response: newer than the list the response holds, or with
// the response holding none.
it.each([
  ["confirms", "a newer list arrives", true],
  ["leaves unconfirmed", "the response has no list", false],
] as const)(
  "%s a rename when %s during its confirming read",
  async (outcome, _name, listed) => {
    const joiner = keypair();
    const named = (name: string, created_at: number) =>
      metadata(relay, id, name, created_at, [["private"], ["t", "stream"]]);
    const roster = (created_at: number, extra: readonly string[][] = []) =>
      signed(relay, {
        kind: 39002,
        content: "",
        created_at,
        tags: [
          ["d", id],
          ["p", authority.pubkey, "", "owner"],
          ["p", viewer.pubkey, "", "admin"],
          ...extra,
        ],
      });
    let served: RelayEvent[] = [
      named("before", 1_700_000_050),
      events[1] as RelayEvent,
      roster(1_700_000_100),
    ];
    let published = false;
    const owner = createRelaySession({
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      membershipAuthority: true,
      media: () => undefined,
      channelDetails: {
        sign: async (template) => signed(viewer, template),
        publish: async () => {
          published = true;
          served = [
            named("after", 1_700_000_200),
            ...served.slice(1, listed ? undefined : 2),
          ];
        },
      },
      query: async (filters) => {
        const answer = filters.flatMap((filter) =>
          served
            .filter((event) => matchesEvent(event, filter))
            .slice(0, filter.limit),
        );
        if (published && filters.some((f) => f.kinds?.includes(39002)))
          owner.session.channels.acceptDiscovery?.([
            roster(1_700_000_300, [["p", joiner.pubkey, "", "member"]]),
          ]);
        return answer;
      },
    });
    const { channels, channelDetails: details } = owner.session;
    try {
      channels.ensureList();
      await vi.waitFor(() => expect(channels.list().channels).toHaveLength(1));
      const base = await details?.load(id);
      if (!details || !base) throw new Error("no details");
      const saved = details.save(base, { ...base, name: "after" });
      if (outcome === "confirms") {
        await expect(saved).resolves.toBeUndefined();
        expect(details.snapshot(id)).toBeUndefined();
      } else {
        await expect(saved).rejects.toThrow();
        expect(details.snapshot(id)?.status).toBe("unconfirmed");
      }
    } finally {
      owner.dispose();
    }
  },
  20_000,
);

it.each([
  ["names the relay on a relay without membership authorities", false],
  ["names no author on a relay with them", true],
] as const)(
  "the list a channel's permissions are read from %s",
  async (_name, membershipAuthority) => {
    const asked: ReadFilter[] = [];
    const served = [
      metadata(relay, id, "plain", 1_700_000_050, [
        ["private"],
        ["t", "stream"],
      ]),
      events[1] as RelayEvent,
      signed(relay, {
        kind: 39002,
        content: "",
        created_at: 1_700_000_100,
        tags: [
          ["d", id],
          ["p", authority.pubkey, "", "owner"],
          ["p", viewer.pubkey, "", "admin"],
        ],
      }),
    ];
    const owner = createRelaySession({
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      ...(membershipAuthority ? { membershipAuthority } : {}),
      media: () => undefined,
      query: async (filters) => {
        asked.push(...filters);
        return filters.flatMap((filter) =>
          served
            .filter((event) => matchesEvent(event, filter))
            .slice(0, filter.limit),
        );
      },
    });
    const { channels } = owner.session;
    try {
      channels.ensureList();
      await vi.waitFor(() => expect(channels.list().channels).toHaveLength(1));
      for (const load of [
        () => owner.session.channelDetails?.load(id),
        () => owner.session.channelLifecycle?.load(id),
        () => owner.session.memberAdministration?.refresh(id),
      ]) {
        asked.length = 0;
        await load();
        const lists = asked.filter(
          (filter) => filter.kinds?.includes(39002) && !filter["#p"],
        );
        expect(lists).toHaveLength(1);
        expect(lists[0]?.authors).toEqual(
          membershipAuthority ? undefined : [relay.pubkey],
        );
      }
    } finally {
      owner.dispose();
    }
  },
);

it("confirms a leave only from the authority's roster", async () => {
  const removed = vi.fn();
  const lifecycle = createChannelLifecycle({
    ...common,
    writer: {
      sign: async (template) => signed(viewer, template),
      // The relay took the leave but the authority has not dropped the viewer.
      publish: async () => {},
    },
    removed,
  }).capability;
  await expect(lifecycle.run("leave", id)).rejects.toBeInstanceOf(
    ChannelLifecycleUnconfirmed,
  );
  expect(removed).not.toHaveBeenCalled();
});

it("joins when the next authority's list doesn't list the viewer, though the old authority's handoff still does", async () => {
  const next = keypair();
  const open = (key: ReturnType<typeof keypair>, created_at: number) =>
    metadata(relay, id, "open", created_at, [
      ["public"],
      ["t", "stream"],
      ["membership_authority", key.pubkey],
    ]);
  const roster = (
    signer: ReturnType<typeof keypair>,
    created_at: number,
    withViewer: boolean,
    extra: readonly string[][] = [],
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
        ...(withViewer ? [["p", viewer.pubkey, "", "member"]] : []),
        ...extra,
      ],
    });
  let events: RelayEvent[] = [
    open(authority, 1_700_000_050),
    roster(authority, 1_700_000_100, true),
  ];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let gated = false;
  const sign = vi.fn(async (template: Parameters<typeof signed>[1]) =>
    signed(viewer, template),
  );
  const publish = vi.fn(async () => {});
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    membershipAuthority: true,
    media: () => undefined,
    channelLifecycle: { sign, publish },
    query: async (filters) => {
      // The background follow of the old authority's handoff.
      if (
        gated &&
        filters.some(
          (filter) =>
            filter.kinds?.includes(39002) &&
            !filter["#p"] &&
            filter.consistency !== "strong",
        )
      )
        await gate;
      return filters.flatMap((filter) =>
        events
          .filter((event) => matchesEvent(event, filter))
          .slice(0, filter.limit),
      );
    },
  });
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(channels.list().channels).toHaveLength(1));
    // The authority removed the viewer unseen (a viewer-scoped scan omits the
    // channel), and handed off; the metadata says so before any list does.
    events = [
      open(next, 1_700_000_300),
      roster(authority, 1_700_000_150, false),
      roster(next, 1_700_000_400, false),
    ];
    channels.refreshList?.();
    await vi.waitFor(() => expect(channels.list().channels).toEqual([]));
    gated = true;
    await channels.resolve?.([id], { consistency: "strong" });
    expect(channels.membership?.(id)?.status).toBe("transition");
    // Now the handoff is served, and it still names the viewer.
    events = [
      ...events.slice(0, 1),
      roster(authority, 1_700_000_200, true, [
        ["membership_authority", next.pubkey],
      ]),
      events[2] as RelayEvent,
    ];
    const joining = owner.session.channelLifecycle?.run("join", id).then(
      () => "resolved",
      () => "rejected",
    );
    for (let tick = 0; tick < 10; tick++) await flush();
    release();
    // Following the handoff can cancel the action it was waiting on; what
    // it must never do is finish having found the viewer listed by the old
    // authority's handoff, and send nothing.
    const outcome = await joining;
    if (outcome === "resolved") expect(sign).toHaveBeenCalled();
    // The next authority's list is the roster: it doesn't list the viewer,
    // so a retry has a join to send.
    owner.session.channelLifecycle?.run("join", id).catch(() => {});
    await vi.waitFor(() => expect(publish).toHaveBeenCalled());
    expect(sign).toHaveBeenCalled();
  } finally {
    owner.dispose();
  }
});

// A response is applied before anything is decided from it, and what is decided
// reads what discovery took. A roster it refused (the wrong community, say) is
// unconfirmed, never a "yes" that suppresses a join or grants a permission.
const COMMUNITY = "55555555-5555-4555-8555-555555555555";
const OTHER_COMMUNITY = "66666666-6666-4666-8666-666666666666";
const channelMetadata = (extra: readonly string[][] = []) =>
  metadata(relay, id, "open", 1_700_000_050, [
    ["public"],
    ["t", "stream"],
    ["membership_authority", authority.pubkey],
    ["community", COMMUNITY],
    ...extra,
  ]);
const communityRoster = (
  created_at: number,
  community: string,
  members: readonly [string, string][],
) =>
  signed(authority, {
    kind: 39002,
    content: "",
    created_at,
    tags: [
      ["d", id],
      ["t", "stream"],
      ["P", authority.pubkey],
      ["community", community],
      ["p", authority.pubkey, "", "owner"],
      ...members.map(([key, role]) => ["p", key, "", role]),
    ],
  });

it("joins when the only list naming the viewer is one discovery refused", async () => {
  let served: RelayEvent[] = [channelMetadata()];
  const sign = vi.fn(async (template: Parameters<typeof signed>[1]) =>
    signed(viewer, template),
  );
  const publish = vi.fn(async () => {});
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    membershipAuthority: true,
    media: () => undefined,
    channelLifecycle: { sign, publish },
    query: async (filters) =>
      filters.flatMap((filter) =>
        served
          .filter((event) => matchesEvent(event, filter))
          .slice(0, filter.limit),
      ),
  });
  try {
    await owner.session.channels.resolve?.([id]);
    // The authority's list names the viewer, for another community: discovery
    // refuses it, so "already a member" is unconfirmed.
    served = [
      channelMetadata(),
      communityRoster(1_700_000_100, OTHER_COMMUNITY, [
        [viewer.pubkey, "member"],
      ]),
    ];
    owner.session.channelLifecycle?.run("join", id).catch(() => {});
    await vi.waitFor(() => expect(publish).toHaveBeenCalled());
  } finally {
    owner.dispose();
  }
});

it("won't load a channel's permissions from a list discovery refused", async () => {
  let rejected = false;
  const mine: [string, string][] = [[viewer.pubkey, "admin"]];
  const served = () => [
    channelMetadata(),
    signed(relay, {
      kind: 39001,
      content: "",
      tags: [
        ["d", id],
        ["p", authority.pubkey, "owner"],
        ["p", viewer.pubkey, "admin"],
      ],
    }),
    rejected
      ? communityRoster(1_700_000_200, OTHER_COMMUNITY, mine)
      : communityRoster(1_700_000_100, COMMUNITY, mine),
  ];
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    membershipAuthority: true,
    media: () => undefined,
    query: async (filters) =>
      filters.flatMap((filter) =>
        served()
          .filter((event) => matchesEvent(event, filter))
          .slice(0, filter.limit),
      ),
  });
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(channels.list().channels).toHaveLength(1));
    await expect(owner.session.channelDetails?.load(id)).resolves.toBeDefined();
    rejected = true;
    await expect(owner.session.channelDetails?.load(id)).rejects.toThrow(
      /changing/,
    );
  } finally {
    owner.dispose();
  }
});

// During a handoff the outgoing authority's list is the membership until the
// next authority publishes. `handedOff`: the channel after the authority handed
// it to `next`, with the relay serving the handoff.
function handoff(next: ReturnType<typeof keypair>) {
  const meta = (created_at: number, named: string, tags: string[][] = []) =>
    metadata(relay, id, "decided", created_at, [
      ["private"],
      ["t", "stream"],
      ["membership_authority", named],
      ...tags,
    ]);
  const roster = (
    signer: ReturnType<typeof keypair>,
    created_at: number,
    role: string | undefined,
    extra: readonly string[][] = [],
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
        ...(role ? [["p", viewer.pubkey, "", role]] : []),
        ...extra,
      ],
    });
  const roles = (role: string | undefined) =>
    signed(relay, {
      kind: 39001,
      content: "",
      tags: [
        ["d", id],
        ["p", authority.pubkey, "owner"],
        ...(role ? [["p", viewer.pubkey, role]] : []),
      ],
    });
  return {
    before: [
      meta(1_700_000_050, authority.pubkey),
      roles("admin"),
      roster(authority, 1_700_000_100, "admin"),
    ],
    handedOff: [
      meta(1_700_000_300, next.pubkey),
      roles("admin"),
      roster(authority, 1_700_000_200, "admin", [
        ["membership_authority", next.pubkey],
      ]),
    ],
    meta,
    roster,
    roles,
  };
}

it("reads details from a settled handoff when the next authority has published nothing, and from its list once it does", async () => {
  const next = keypair();
  const channel = handoff(next);
  let served: RelayEvent[] = channel.before;
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    membershipAuthority: true,
    media: () => undefined,
    query: async (filters) =>
      filters.flatMap((filter) =>
        served
          .filter((event) => matchesEvent(event, filter))
          .slice(0, filter.limit),
      ),
  });
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(channels.list().channels).toHaveLength(1));
    // The authority handed off unseen. The next authority has no list, so the
    // handoff stays the membership: its roles are the viewer's.
    served = channel.handedOff;
    await channels.resolve?.([id], { consistency: "strong" });
    await vi.waitFor(() =>
      expect(channels.membership?.(id)).toEqual({
        signer: next.pubkey,
        status: "settled",
      }),
    );
    await expect(owner.session.channelDetails?.load(id)).resolves.toMatchObject(
      { canEdit: true },
    );
    // The next authority publishes a newer list, which demotes the viewer.
    served = [
      channel.meta(1_700_000_300, next.pubkey),
      channel.roles(undefined),
      channel.roster(authority, 1_700_000_200, "admin", [
        ["membership_authority", next.pubkey],
      ]),
      channel.roster(next, 1_700_000_400, "member"),
    ];
    await expect(owner.session.channelDetails?.load(id)).resolves.toMatchObject(
      { canEdit: false },
    );
  } finally {
    owner.dispose();
  }
});

// `moved`: when the channel handed off to the next authority, which then
// accepted the join without telling the session: before the join was checked,
// or only as it was sent. Either way the old authority's viewer-scoped list is
// empty, and the join confirms from the next authority's.
it.each(["before the join", "as the join is sent"] as const)(
  "joins when the next authority lists the viewer after the channel moved %s",
  async (moved) => {
    const next = keypair();
    const channel = handoff(next);
    const open = (created_at: number, named: string) =>
      metadata(relay, id, "open", created_at, [
        ["public"],
        ["t", "stream"],
        ["membership_authority", named],
      ]);
    // A public preview, settled on the old authority, whose list doesn't name
    // the viewer.
    let served: RelayEvent[] = [
      open(1_700_000_050, authority.pubkey),
      channel.roster(authority, 1_700_000_100, undefined),
    ];
    const sign = vi.fn(async (template: Parameters<typeof signed>[1]) =>
      signed(viewer, template),
    );
    const handedOff = () => [
      open(1_700_000_300, next.pubkey),
      channel.roster(authority, 1_700_000_200, undefined, [
        ["membership_authority", next.pubkey],
      ]),
    ];
    const publish = vi.fn(async () => {
      // The next authority accepts the join; the session isn't told.
      served = [
        ...(moved === "as the join is sent" ? handedOff() : served),
        channel.roster(next, 1_700_000_500, "member"),
      ];
    });
    const owner = createRelaySession({
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      membershipAuthority: true,
      media: () => undefined,
      channelLifecycle: { sign, publish },
      query: async (filters) =>
        filters.flatMap((filter) =>
          served
            .filter((event) => matchesEvent(event, filter))
            .slice(0, filter.limit),
        ),
    });
    try {
      await owner.session.channels.resolve?.([id], { consistency: "strong" });
      expect(owner.session.channels.membership?.(id)?.signer).toBe(
        authority.pubkey,
      );
      // The channel moves: the metadata names the next authority, and the old
      // one's handoff doesn't list the viewer, so the viewer-scoped read is empty.
      if (moved === "before the join") served = handedOff();
      await expect(
        owner.session.channelLifecycle?.run("join", id),
      ).resolves.toBeUndefined();
      expect(publish).toHaveBeenCalledOnce();
    } finally {
      owner.dispose();
    }
  },
  20_000,
);

// A leave's readback asks the signer it knew, for lists naming the viewer. If
// an owner upgrades the channel to another key meanwhile, the old signer's
// list no longer names the viewer and the new one's does: an empty answer from
// the outgoing signer is not the viewer's removal.
// `upgrade`: an owner moves the channel to another key, whose list names the
// viewer, after the relay applied the leave. `teach`: the session learns of it
// while the readback is in flight; otherwise it never sees it.
// A relay-managed private channel removes the leaver's access before it emits
// the roster, so an ordinary leave reads back nothing: that is the loss. A read
// that failed says nothing. `fail`: the relay is unreachable after the leave.
// `unlisted`: the channel, whose metadata the writer still returns after the
// leave, with no list.
async function leave(
  upgrade: boolean,
  teach: boolean,
  fail = false,
  regrant = false,
  unlisted?: Readonly<{ access: "private" | "public"; named?: string }>,
) {
  const next = keypair();
  const owned = (created_at: number, named?: string) =>
    metadata(relay, id, "stream", created_at, [
      [unlisted?.access ?? "private"],
      ["t", "stream"],
      ...(named ? [["membership_authority", named]] : []),
    ]);
  const members = (
    signer: ReturnType<typeof keypair>,
    created_at: number,
    withViewer: boolean,
    extra: readonly string[][] = [],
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
        ...(withViewer ? [["p", viewer.pubkey, "", "admin"]] : []),
        ...extra,
      ],
    });
  const roles = signed(relay, {
    kind: 39001,
    content: "",
    tags: [
      ["d", id],
      ["p", authority.pubkey, "owner"],
      ["p", viewer.pubkey, "admin"],
    ],
  });
  const channel = owned(1_700_000_050, unlisted?.named);
  let served: RelayEvent[] = [
    channel,
    roles,
    members(unlisted?.named ? authority : relay, 1_700_000_100, true),
  ];
  let readback = "idle" as "idle" | "armed" | "done";
  const publish = vi.fn(async () => {
    // The relay applies the leave; an owner may then upgrade the channel, and
    // the new authority's list names the viewer.
    served = upgrade
      ? [
          owned(1_700_000_300, next.pubkey),
          roles,
          members(relay, 1_700_000_250, false),
          members(next, 1_700_000_400, true),
        ]
      : unlisted
        ? [channel]
        : [];
    readback = "armed";
  });
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    membershipAuthority: true,
    media: () => undefined,
    channelLifecycle: {
      sign: async (template) => signed(viewer, template),
      publish,
    },
    query: async (filters) => {
      if (fail && readback === "armed")
        throw new ReadError("unavailable", "relay unavailable");
      const leaving = filters.some(
        (filter) =>
          filter.kinds?.includes(39002) &&
          filter["#p"] &&
          filter.consistency === "strong",
      );
      const answer = filters.flatMap((filter) =>
        served
          .filter((event) => matchesEvent(event, filter))
          .slice(0, filter.limit),
      );
      // `regrant`: the writer's read is answered empty, and while that answer
      // is in flight a newer list from the same signer restores the viewer.
      if (
        regrant &&
        readback === "armed" &&
        filters.some(
          (filter) =>
            filter.kinds?.includes(39002) &&
            !filter["#p"] &&
            filter.consistency === "strong",
        )
      ) {
        readback = "done";
        const grant = members(relay, 1_700_000_400, true);
        served = [grant];
        owner.session.channels.acceptDiscovery?.([grant]);
      }
      if (leaving && readback === "armed") {
        readback = "done";
        // The session learns of the upgrade while this read is in flight.
        if (teach)
          await owner.session.channels.resolve?.([id], {
            consistency: "strong",
          });
      }
      return answer;
    },
  });
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(channels.list().channels).toHaveLength(1));
    const outcome = await owner.session.channelLifecycle?.run("leave", id).then(
      () => "left" as const,
      (error: unknown) => error,
    );
    return { outcome, channels };
  } finally {
    owner.dispose();
  }
}

it("completes an ordinary leave from the writer's current roster", async () => {
  const { outcome, channels } = await leave(false, false);
  expect(outcome).toBe("left");
  expect(channels.list().channels).toEqual([]);
}, 20_000);

it("keeps a channel after a leave when a newer list restores the viewer while the empty read is in flight", async () => {
  const { outcome, channels } = await leave(false, false, false, true);
  expect(outcome).toBeInstanceOf(ChannelLifecycleUnconfirmed);
  expect(channels.get?.(id)).toBeDefined();
}, 20_000);

// Only a private channel the relay manages loses its list with the viewer's
// access. Elsewhere a missing list says nothing about the viewer.
it.each([
  [
    "a private channel an authority manages",
    { access: "private", named: authority.pubkey },
  ],
  ["a public channel the relay manages", { access: "public" }],
] as const)(
  "keeps %s after a leave when the writer returns its metadata but no list",
  async (_name, unlisted) => {
    const { outcome, channels } = await leave(
      false,
      false,
      false,
      false,
      unlisted,
    );
    expect(outcome).toBeInstanceOf(ChannelLifecycleUnconfirmed);
    expect(channels.get?.(id)).toBeDefined();
  },
  20_000,
);

it("keeps a channel after a leave when the relay can't be read to confirm it", async () => {
  const { outcome, channels } = await leave(false, false, true);
  expect(outcome).toBeInstanceOf(ChannelLifecycleUnconfirmed);
  expect(channels.get?.(id)).toBeDefined();
}, 20_000);

it("keeps a channel after a leave when the channel moved to another authority during the readback", async () => {
  const { outcome, channels } = await leave(true, true);
  expect(outcome).toBeInstanceOf(ChannelLifecycleUnconfirmed);
  expect(channels.get?.(id)).toBeDefined();
}, 20_000);

it("keeps a channel after a leave when an upgrade restored the viewer that the session never saw", async () => {
  const { outcome, channels } = await leave(true, false);
  expect(outcome).toBeInstanceOf(ChannelLifecycleUnconfirmed);
  expect(channels.get?.(id)).toBeDefined();
}, 20_000);
