// Test-only relay stand-in. Real sessions, outboxes, event signatures and owner
// attestations; an in-memory server models membership and atomic artifact heads.
import { schnorr } from "@noble/curves/secp256k1.js";
import { bytesToHex } from "nostr-tools/utils";
import type { BuzzClient, Filter } from "../../buzz-mcp/client";
import {
  eventDto,
  type ReadFilter,
  type RelayEvent,
} from "../../features/relay/events";
import { createRelaySession } from "../../features/relay/session";
import type { LiveCallbacks } from "../../features/relay/live";
import { PublishRejected } from "../../features/relay/outbox";
import {
  bounds,
  keypair,
  signed,
  type Key,
} from "../../features/relay/testing";
import type { RelayWriter } from "../../features/relay/transport";
import { createArtifactSummaryReader } from "../../features/relay/artifact-summaries";
import {
  DOC_KIND,
  DOC_LABEL,
  docTag,
  docTemplate,
  parseDoc,
  type Doc,
  type DocDraft,
} from "./model";

export async function docsFixture(
  options: { live?: boolean; artifactReadMode?: "compact" | "legacy" } = {},
) {
  let live: LiveCallbacks | undefined;
  let liveChannels: readonly string[] = [];
  const viewer = keypair(),
    relay = keypair(),
    carl = keypair(),
    ned = keypair(),
    sam = keypair();
  const origin = "https://docs.example.test";
  let tick = 1_790_000_000;
  let failArtifact = false,
    loseArtifactReceipt = false,
    storeMemberships = false,
    inventoryUnavailable = false;
  const profiles: RelayEvent[] = [];
  for (const [key, name] of [
    [carl, "Carl"],
    [ned, "Ned"],
  ] as const) {
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`nostr:agent-auth:${key.pubkey}:`),
    );
    const auth = [
      "auth",
      viewer.pubkey,
      "",
      bytesToHex(schnorr.sign(new Uint8Array(digest), viewer.secret)),
    ];
    profiles.push(
      eventDto(
        signed(key, {
          kind: 0,
          content: JSON.stringify({ name, bot: true }),
          tags: [auth],
        }),
      ),
    );
  }
  for (const [key, name] of [
    [viewer, "Taylor"],
    [sam, "Sam"],
  ] as const)
    profiles.push(
      eventDto(
        signed(key, { kind: 0, content: JSON.stringify({ name }), tags: [] }),
      ),
    );
  const channels = new Map<
    string,
    {
      id: string;
      name: string;
      creator: string;
      labels: string[];
      type: string;
      roles: Record<string, string>;
      visibility?: "public" | "private";
      joinRole?: "guest" | "member";
      updated: number;
      created: number;
    }
  >();
  const heads = new Map<string, RelayEvent>();
  const revisions: RelayEvent[] = [],
    accepted: RelayEvent[] = [],
    queries: ReadFilter[][] = [];
  const artifactReadListeners = new Set<() => void>();
  let artifactReads = {
    summaryReads: 0,
    bodySearches: 0,
    fullRevisions: 0,
    bytes: 0,
  };
  const encoder = new TextEncoder();
  function recordArtifactRead(
    response: unknown,
    changes: Partial<Omit<typeof artifactReads, "bytes">>,
  ) {
    artifactReads = {
      summaryReads: artifactReads.summaryReads + (changes.summaryReads ?? 0),
      bodySearches: artifactReads.bodySearches + (changes.bodySearches ?? 0),
      fullRevisions: artifactReads.fullRevisions + (changes.fullRevisions ?? 0),
      bytes:
        artifactReads.bytes +
        encoder.encode(JSON.stringify(response)).byteLength,
    };
    for (const listener of artifactReadListeners) listener();
  }
  let agentKeys = [carl.pubkey, ned.pubkey];
  const channelSnapshots = new Map<
    string,
    { state: string; events: ReturnType<typeof eventDto>[] }
  >();
  const channelEvents = () =>
    [...channels.values()].flatMap((channel) => {
      // A relay serves persisted signed snapshots, not newly signed copies on
      // every read. Include all fields: tests also mutate roles directly.
      const state = JSON.stringify(channel);
      const cached = channelSnapshots.get(channel.id);
      if (cached?.state === state) return cached.events;
      const tags = [
        ["d", channel.id],
        ["t", channel.type],
        ...channel.labels.map((label) => ["t", label]),
      ];
      const events = [
        signed(relay, {
          kind: 39000,
          created_at: channel.updated,
          content: "",
          tags: [
            ...tags,
            ["P", channel.creator],
            ["created_at", String(channel.created)],
            ["name", channel.name],
            [channel.visibility ?? "private"],
            ["join_role", channel.joinRole ?? "member"],
            ...(channel.type === "system" && channel.visibility !== "public"
              ? [["hidden"]]
              : []),
          ],
        }),
        signed(relay, {
          kind: 39001,
          created_at: channel.updated,
          content: "",
          tags: [
            ...tags,
            ...Object.entries(channel.roles)
              .filter(([, role]) => role === "owner" || role === "admin")
              .map(([key, role]) => ["p", key, role]),
          ],
        }),
        signed(relay, {
          kind: 39002,
          created_at: channel.updated,
          content: "",
          tags: [
            ...tags,
            ...Object.entries(channel.roles).map(([key, role]) => [
              "p",
              key,
              "",
              role,
            ]),
          ],
        }),
      ].map(eventDto);
      channelSnapshots.set(channel.id, { state, events });
      return events;
    });
  const matchingEvents = (
    who: string,
    filters: readonly ReadFilter[],
    bodyContains?: string,
    before?: number,
  ) => {
    return filters.flatMap((filter) => {
      let pool =
        filter.artifact === "history"
          ? [...revisions].reverse()
          : [
              ...profiles,
              ...channelEvents(),
              ...(filter.ids ? revisions : heads.values()),
              ...accepted.filter((event) => event.kind !== 45010),
            ];
      pool = pool.filter((event) => {
        if (before !== undefined && revisions.indexOf(event) + 1 >= before)
          return false;
        if (
          bodyContains !== undefined &&
          (docTag(event, "op") === "delete" ||
            !event.content.toLowerCase().includes(bodyContains.toLowerCase()))
        )
          return false;
        const channel = channels.get(
          docTag(
            event,
            event.kind >= 39000 && event.kind <= 39003 ? "d" : "h",
          ) ?? "",
        );
        if (channel && !channel.roles[who] && channel.visibility !== "public")
          return false;
        if (
          channel?.type === "system" &&
          !(filter["#h"] || filter["#d"] || filter["#t"])
        )
          return false;
        if (filter.artifact === "current" && docTag(event, "op") === "delete")
          return false;
        if (filter.kinds && !filter.kinds.includes(event.kind)) return false;
        if (filter.ids && !filter.ids.includes(event.id)) return false;
        if (filter.authors && !filter.authors.includes(event.pubkey))
          return false;
        for (const [key, values] of Object.entries(filter))
          if (
            key.startsWith("#") &&
            Array.isArray(values) &&
            !event.tags.some(
              ([name, value]) =>
                name === key.slice(1) && values.includes(value),
            )
          )
            return false;
        if (
          filter.until !== undefined &&
          (event.created_at > filter.until ||
            (event.created_at === filter.until &&
              filter.before_id &&
              event.id <= filter.before_id))
        )
          return false;
        return true;
      });
      if (filter.artifact !== "history")
        pool.sort(
          (a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id),
        );
      const page = pool.slice(
        filter.offset ?? 0,
        (filter.offset ?? 0) + filter.limit,
      );
      const channelId = filter["#h"]?.[0];
      if (channelId && filter.kinds?.includes(9))
        page.push(
          bounds(relay, channelId, "head", {
            has_more: false,
            next_cursor: null,
          }),
        );
      return page;
    });
  };
  const queryAs = async (who: string, filters: readonly ReadFilter[]) => {
    queries.push(filters.map((filter) => ({ ...filter })));
    return matchingEvents(who, filters);
  };
  const publishAs = async (who: string, event: RelayEvent) => {
    const id = docTag(event, "h") ?? "";
    const channel = channels.get(id);
    const role = channel?.roles[who];
    if (event.kind === 9007) {
      if (channel) throw new PublishRejected("duplicate: channel exists");
      channels.set(id, {
        id,
        name: docTag(event, "name") ?? "Doc",
        creator: who,
        type: docTag(event, "channel_type") ?? "stream",
        labels: event.tags
          .filter(([key]) => key === "t")
          .map(([, value]) => value ?? ""),
        roles: { [who]: "owner" },
        updated: ++tick,
        created: tick,
      });
    } else if (
      event.kind === 9000 ||
      event.kind === 9001 ||
      event.kind === 9002
    ) {
      if (!channel || (role !== "owner" && role !== "admin"))
        throw new PublishRejected("restricted: administration denied");
      const key = docTag(event, "p") ?? "";
      // NIP-MA: stored for the channel's authority; nobody is added.
      if (event.kind === 9000 && storeMemberships)
        return "pending: waiting for the membership authority";
      if (event.kind === 9000) {
        const requested = docTag(event, "role") ?? "member";
        channel.roles[key] =
          requested === "member" && agentKeys.includes(key) ? "bot" : requested;
      }
      if (event.kind === 9001) delete channel.roles[key];
      if (event.kind === 9002) {
        if (event.tags.some(([key]) => key === "t"))
          channel.labels = event.tags
            .filter(([key]) => key === "t")
            .map(([, value]) => value ?? "")
            .filter(Boolean);
        channel.name = docTag(event, "name") ?? channel.name;
        const visibility = docTag(event, "visibility");
        if (visibility)
          channel.visibility = visibility === "open" ? "public" : "private";
        const joinRole = docTag(event, "join_role");
        if (joinRole === "guest" || joinRole === "member")
          channel.joinRole = joinRole;
      }
      channel.updated = ++tick;
    } else if (event.kind === 45010) {
      if (failArtifact) {
        failArtifact = false;
        throw new PublishRejected("invalid: fixture refused this save");
      }
      if (
        role === "guest" ||
        (!role &&
          !(channel?.visibility === "public" && channel.joinRole !== "guest"))
      )
        throw new PublishRejected("restricted: write denied");
      const d = docTag(event, "d") ?? "",
        prior = heads.get(d);
      if (prior?.id === event.id) return "duplicate: accepted";
      if (
        (prior && docTag(event, "prev") !== prior.id) ||
        (!prior && docTag(event, "op") !== "create")
      )
        throw new PublishRejected("conflict: stale revision");
      // NIP-AR roots are conversation anchors, not artifact revision IDs.
      const root = docTag(event, "root"),
        oldRoot = prior ? docTag(prior, "root") : undefined;
      if (docTag(event, "op") === "delete" && root !== oldRoot)
        throw new PublishRejected("invalid: delete preserves root");
      if (root && (!prior || root !== oldRoot)) {
        const anchor = accepted.find((item) => item.id === root);
        if (
          !anchor ||
          docTag(anchor, "h") !== id ||
          ![9, 40002, 45001, 45003].includes(anchor.kind)
        )
          throw new PublishRejected(
            "invalid: root must be an existing conversation anchor in home",
          );
      }
      heads.set(d, event);
      revisions.push(event);
      if (loseArtifactReceipt) {
        loseArtifactReceipt = false;
        throw new Error("Connection lost after acceptance");
      }
    }
    accepted.push(event);
    return "saved";
  };
  const signer = (key: Key): RelayWriter => ({
    kinds: [9, 9007, 9000, 9001, 9002, 45010],
    sign: async (template) => eventDto(signed(key, template)),
    publish: (event) => publishAs(key.pubkey, event),
  });
  const writer = signer(viewer);
  const summaryReader = (who: string) =>
    createArtifactSummaryReader(
      async ({ query, bodyContains, cursor }, signal) => {
        const { artifact, ...scope } = query;
        const filter = artifact === "head" ? scope : { ...scope, artifact };
        const summaries = matchingEvents(
          who,
          [filter],
          bodyContains,
          cursor === undefined ? undefined : Number(cursor.split(":")[0]),
        ).flatMap((event) => {
          const doc = parseDoc(event);
          const previousRevision = docTag(event, "prev") ?? null;
          const [annotation, ...duplicates] = event.tags.filter(
            ([key]) => key === "preview",
          );
          const preview = annotation?.[1];
          return doc
            ? [
                {
                  artifactId: doc.id,
                  channelId: doc.channel,
                  artifactType: docTag(event, "type"),
                  revision: event.id,
                  editor: event.pubkey,
                  createdAt: event.created_at,
                  deleted: doc.deleted,
                  title: doc.deleted ? null : doc.title,
                  preview:
                    artifact !== "history" &&
                    !doc.deleted &&
                    duplicates.length === 0 &&
                    annotation?.length === 3 &&
                    annotation[2] === (previousRevision ?? "") &&
                    preview &&
                    new TextEncoder().encode(preview).length <= 512
                      ? preview
                      : null,
                  ...(artifact === "history"
                    ? { cursor: `${revisions.indexOf(event) + 1}:${event.id}` }
                    : {}),
                  previousRevision,
                },
              ]
            : [];
        });
        signal.throwIfAborted();
        const response = { summaries };
        recordArtifactRead(response, {
          summaryReads: 1,
          bodySearches: bodyContains === undefined ? 0 : 1,
        });
        return Response.json(response);
      },
    );
  const owner = createRelaySession(
    {
      scope: origin,
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      archiveAuthority: relay.pubkey,
      channelIdentity: true,
      media: () => undefined,
      async query(filters, signal) {
        const events = await queryAs(viewer.pubkey, filters);
        signal?.throwIfAborted();
        if (options.artifactReadMode) {
          const artifacts = events.filter((event) => event.kind === DOC_KIND);
          if (artifacts.length)
            recordArtifactRead(artifacts, { fullRevisions: artifacts.length });
        }
        return events;
      },
      ...(options.artifactReadMode === "compact"
        ? {
            artifactSummaries: summaryReader(viewer.pubkey),
          }
        : {}),
      writer,
      configArtifacts: writer,
      memberAdministration: writer,
      channelDetails: writer,
      readAgentLibrary: async () => {
        if (inventoryUnavailable) throw new Error("Inventory unavailable");
        return {
          definitions: [],
          identities: agentKeys.map((pubkey) => ({
            pubkey,
            name: pubkey === carl.pubkey ? "Carl" : "Ned",
          })),
        };
      },
      subscribe(callbacks) {
        live = callbacks;
        if (options.live) callbacks.state({ status: "connected", routes: [] });
        return {
          update(channels) {
            liveChannels = channels;
          },
          retry() {},
          dispose() {
            live = undefined;
            liveChannels = [];
          },
        };
      },
    },
    { outboxStorage: { load: () => [], save() {} } },
  );
  const client = (key = carl): BuzzClient => ({
    pubkey: key.pubkey,
    key: key.pubkey,
    owner: viewer.pubkey,
    relayAuthor: relay.pubkey,
    ...(options.artifactReadMode === "compact"
      ? { artifactSummaries: summaryReader(key.pubkey) }
      : {}),
    query: (filters: readonly Filter[]) =>
      queryAs(key.pubkey, filters as readonly ReadFilter[]),
    publish: async (template) => {
      const event = eventDto(
        signed(key, {
          ...template,
          tags: template.tags.map((tag) => [...tag]),
          created_at: ++tick,
        }),
      );
      await publishAs(key.pubkey, event);
      return event;
    },
    read: async () => new TextEncoder().encode("# File contents"),
    upload: async () => {
      throw new Error("No uploads in this fixture");
    },
    media: async () => {
      throw new Error("No media in this fixture");
    },
    memories: async () => ({ entries: [], partial: false }),
    remember: async () => {},
  });
  function seed(title: string, markdown: string, agents = true): Doc {
    const id = crypto.randomUUID();
    channels.set(id, {
      id,
      name: `Doc ${id.slice(0, 8)}`,
      creator: viewer.pubkey,
      type: "system",
      labels: [DOC_LABEL, `${DOC_LABEL}.${id}`],
      roles: {
        [viewer.pubkey]: "owner",
        ...(agents ? { [carl.pubkey]: "member", [ned.pubkey]: "member" } : {}),
      },
      updated: ++tick,
      created: tick,
    });
    const template = docTemplate({ id, channel: id }, { title, markdown });
    const event = eventDto(
      signed(viewer, {
        ...template,
        tags: template.tags.map((tag) => [...tag]),
        created_at: ++tick,
      }),
    );
    heads.set(id, event);
    revisions.push(event);
    const doc = parseDoc(event);
    if (!doc) throw new Error("Invalid fixture doc");
    return doc;
  }
  async function edit(key: Key, doc: Doc, draft: DocDraft) {
    const base = parseDoc(heads.get(doc.id) ?? doc.event);
    if (!base) throw new Error("No doc head");
    return client(key).publish(docTemplate(base, draft, base));
  }
  function deliverBatch(events: readonly RelayEvent[]) {
    const channels = new Set<string>();
    const followed = events.filter((event) => {
      const channel = docTag(
        event,
        event.kind === 39000 || event.kind === 39002 ? "d" : "h",
      );
      if (!channel || !liveChannels.includes(channel)) return false;
      channels.add(channel);
      return true;
    });
    if (options.live && followed.length)
      live?.receive(followed, { phase: "live", sourceChannels: [...channels] });
  }
  return {
    owner,
    session: owner.session,
    viewer,
    relay,
    carl,
    ned,
    sam,
    origin,
    channels,
    profiles,
    heads,
    revisions,
    accepted,
    queries,
    artifactReads: {
      snapshot: () => artifactReads,
      subscribe(listener: () => void) {
        artifactReadListeners.add(listener);
        return () => void artifactReadListeners.delete(listener);
      },
    },
    liveChannels: () => liveChannels,
    deliver: (event: RelayEvent) => deliverBatch([event]),
    deliverBatch,
    client,
    seed,
    edit,
    failNextArtifact: () => {
      failArtifact = true;
    },
    storeMembershipsForAuthority: () => {
      storeMemberships = true;
    },
    loseNextReceipt: () => {
      loseArtifactReceipt = true;
    },
    unavailableInventory: () => {
      inventoryUnavailable = true;
    },
    setAgentKeys: (keys: string[]) => {
      agentKeys = keys;
    },
    dispose: owner.dispose,
  };
}
