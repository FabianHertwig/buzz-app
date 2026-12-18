// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { assert, expect, it, vi } from "vitest";
import { createTelemetryEmitter } from "../../features/telemetry/emitter";
import { createSearchTelemetry } from "../../features/telemetry/search";
import { ReadError } from "../../features/relay/errors";
import { createRelaySession } from "../../features/relay/session";
import {
  keypair,
  message,
  metadata,
  roster,
  scriptedTransport,
  signed,
} from "../../features/relay/testing";
import { eventDto } from "../../features/relay/events";
import { PAGE_SIZE, useSearchMessages } from "./useSearchMessages";

it.each([
  { observed: false, query: "deploy" },
  { observed: true, query: "deploy" },
  { observed: true, query: "from:me" },
])(
  "attributes observed=$observed query=$query reads across pages and detach",
  async ({ observed, query }) => {
    const viewer = keypair(),
      relay = keypair();
    const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
    const discovery = [
      metadata(relay, "crew", "crew"),
      roster(relay, "crew", [viewer.pubkey]),
    ];
    const queued = message(viewer, "crew", "deploy queued", 1700000200);
    const owner = createRelaySession(
      {
        ...wire.transport,
        writer: {
          sign: async (template) => signed(viewer, template),
          publish: async () => {},
        },
        query(filters, signal) {
          return filters.some((filter) => filter.kinds?.includes(9))
            ? wire.transport.query(filters, signal)
            : Promise.resolve(
                discovery.filter((event) =>
                  filters.some((filter) => filter.kinds?.includes(event.kind)),
                ),
              );
        },
      },
      observed
        ? {
            outboxStorage: {
              load: () => [{ event: queued, delivery: "unknown" }],
              save() {},
            },
          }
        : {},
    );
    const reads = vi.fn(owner.session.readPage);
    const searchSession = { ...owner.session, readPage: reads };
    const emitter = createTelemetryEmitter();
    const events: import("../../features/telemetry/search-events").SearchEvent[] =
      [];
    const off = observed
      ? emitter.subscribe("search", (event) => events.push(event), {
          communities: ["https://relay.test"],
        })
      : () => {};
    const observer = createSearchTelemetry(emitter);
    observer.update(
      "one",
      { community: "https://relay.test", scope: "global" },
      { queryText: query, filters: {}, sort: "relevance" },
    );
    try {
      owner.session.channels.ensureList();
      await waitFor(() =>
        expect(owner.session.channels.get?.("crew")).toBeDefined(),
      );
      const hook = renderHook(
        ({ agents }) =>
          useSearchMessages(
            searchSession,
            query,
            undefined,
            undefined,
            agents,
            "relevance",
            1,
            () => observer.observe("one"),
          ),
        { initialProps: { agents: new Map<string, string>() } },
      );
      await waitFor(() => expect(wire.pending).toHaveLength(1));
      const first = wire.next();
      if (observed && query === "deploy") {
        const issued = events.find((event) => event.type === "queryIssued");
        assert.exists(issued);
        expect(first.filters[0]).toMatchObject({
          query_id: issued.queryId,
          attempt: issued.attempt,
        });
      } else {
        expect(first.filters[0]).not.toHaveProperty("query_id");
        expect(first.filters[0]).not.toHaveProperty("attempt");
      }
      const hits = Array.from({ length: PAGE_SIZE }, (_, index) =>
        message(
          viewer,
          observed && index === 0 ? "ghost" : "crew",
          `deploy ${index}`,
          1700000000 + index,
        ),
      );
      await act(async () => first.respond(hits));
      await waitFor(() => expect(hook.result.current.loading).toBe(false));
      const firstVisible = hook.result.current.messages.find(
        (hit) => hit.id === hits[observed ? 1 : 0]?.id,
      );
      expect(firstVisible?.relayRank).toBe(observed ? 2 : undefined);
      const pageAnswer = await reads.mock.results[0]?.value;
      if (observed) {
        expect([...(pageAnswer?.relayRanks?.keys() ?? [])].sort()).toEqual(
          hits
            .slice(1)
            .map((hit) => hit.id)
            .sort(),
        );
        expect(firstVisible?.searchSource).toBe("relay");
        const local = hook.result.current.messages.find(
          (hit) => hit.id === queued.id,
        );
        // Ordinary local projection cannot decide server-ranked text eligibility.
        if (query === "deploy") expect(local).toBeUndefined();
        else {
          assert.exists(local);
          expect(local.searchSource).toBe("local");
          expect(local.relayRank).toBeUndefined();
        }
        expect(
          hook.result.current.messages.some((hit) => hit.channelId === "ghost"),
        ).toBe(false);
      } else expect(pageAnswer).not.toHaveProperty("relayRanks");
      act(() => hook.result.current.loadMore());
      await waitFor(() => expect(wire.pending).toHaveLength(1));
      const page = wire.next();
      if (observed && query === "deploy")
        expect(page.filters[0]).toMatchObject({
          query_id: first.filters[0]?.query_id,
          attempt: 1,
          page: 2,
        });
      else expect(page.filters[0]).not.toHaveProperty("query_id");
      await act(async () => page.respond([]));
      await waitFor(() => expect(hook.result.current.loadingMore).toBe(false));
      if (observed) {
        act(() => hook.result.current.retry());
        await waitFor(() => expect(wire.pending).toHaveLength(1));
        const retry = wire.next();
        if (query === "deploy")
          expect(retry.filters[0]).toMatchObject({
            query_id: first.filters[0]?.query_id,
            attempt: 2,
          });
        else expect(retry.filters[0]).not.toHaveProperty("query_id");
        expect(observer.matches(firstVisible?.searchAttempt)).toBe(false);
        await act(async () => retry.respond(hits.slice(1, 3)));
        await waitFor(() => expect(hook.result.current.loading).toBe(false));
      }
      if (observed) {
        // An agent-name refresh reruns the effect without changing the owner.
        // The old displayed rows must keep their old provenance meanwhile.
        const held = hook.result.current.messages;
        act(() =>
          hook.rerender({ agents: new Map([[viewer.pubkey, "Viewer"]]) }),
        );
        await waitFor(() => expect(wire.pending).toHaveLength(1));
        expect(hook.result.current.messages).toEqual(held);
        expect(held.length).toBeGreaterThan(0);
        expect(observer.matches(held[0]?.searchAttempt)).toBe(false);
        const refreshed = wire.next();
        await act(async () => refreshed.respond(hits.slice(1, 3)));
        await waitFor(() =>
          expect(hook.result.current.messages.length).toBeGreaterThan(0),
        );
        expect(
          observer.matches(hook.result.current.messages[0]?.searchAttempt),
        ).toBe(true);
      }
      off();
      act(() => hook.result.current.retry());
      await waitFor(() => expect(wire.pending).toHaveLength(1));
      const unobserved = wire.next();
      expect(unobserved.filters[0]).not.toHaveProperty("query_id");
      expect(unobserved.filters[0]).not.toHaveProperty("attempt");
      await act(async () => unobserved.respond([]));
    } finally {
      off();
      cleanup();
      owner.dispose();
    }
  },
);

it.each([
  { count: 0, scope: "crew", dropped: false },
  { count: 19, scope: "crew", dropped: false },
  { count: 20, scope: "crew", dropped: false },
  { count: 20, scope: undefined, dropped: true },
  { count: 20, scope: "crew", dropped: true },
])(
  "pages $count relay hits with scope=$scope and dropped=$dropped while preserving queued messages",
  async ({ count, scope, dropped }) => {
    const viewer = keypair();
    const relay = keypair();
    const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
    const queued = Array.from({ length: 20 }, (_, index) => ({
      event: message(viewer, "crew", `queued ${index}`, 1700000100 + index),
      delivery: "unknown" as const,
    }));
    const discovery = [
      metadata(relay, "crew", "crew"),
      roster(relay, "crew", [viewer.pubkey]),
    ];
    const owner = createRelaySession(
      {
        ...wire.transport,
        writer: {
          sign: async (template) => signed(viewer, template),
          publish: async () => {},
        },
        query(filters, signal) {
          if (filters.some((filter) => filter.kinds?.includes(9)))
            return wire.transport.query(filters, signal);
          return Promise.resolve(
            discovery.filter((event) =>
              filters.some((filter) => filter.kinds?.includes(event.kind)),
            ),
          );
        },
      },
      { outboxStorage: { load: () => queued, save() {} } },
    );
    try {
      owner.session.channels.ensureList();
      await waitFor(() =>
        expect(owner.session.channels.get?.("crew")).toBeDefined(),
      );
      const { result } = renderHook(() =>
        useSearchMessages(owner.session, "before:2026-10-01", scope),
      );
      await waitFor(() => expect(wire.pending).toHaveLength(1));
      const first = wire.next();
      expect(first.filters).toEqual([
        {
          kinds: [40002, 40008, 9],
          limit: 20,
          ...(scope ? { "#h": [scope] } : {}),
          until: expect.any(Number),
        },
      ]);
      await act(async () =>
        first.respond([
          ...Array.from({ length: count - Number(dropped) }, (_, index) =>
            message(viewer, "crew", `remote ${index}`, 1700000000 + index),
          ),
          ...(dropped
            ? [message(viewer, "ghost", "inaccessible", 1700000000)]
            : []),
        ]),
      );
      await waitFor(() => expect(result.current.loading).toBe(false));
      expect(result.current.messages).toHaveLength(
        20 + count - Number(dropped),
      );
      expect(
        result.current.messages.some(({ channelId }) => channelId === "ghost"),
      ).toBe(false);
      expect(result.current.hasMore).toBe(count === 20);
      if (count === 20) {
        act(() => result.current.loadMore());
        await waitFor(() => expect(wire.pending).toHaveLength(1));
        const next = wire.next();
        expect(next.filters).toEqual([{ ...first.filters[0], page: 2 }]);
        await act(async () =>
          next.respond(
            dropped
              ? [message(viewer, "crew", "older page two hit", 1699999999)]
              : [],
          ),
        );
        await waitFor(() => expect(result.current.loadingMore).toBe(false));
        expect(result.current.hasMore).toBe(false);
        expect(result.current.messages).toHaveLength(20 + count);
        if (dropped)
          expect(result.current.messages.at(-1)?.preview).toBe(
            "older page two hit",
          );
      }
      expect(
        result.current.messages.filter(({ preview }) =>
          preview.startsWith("queued "),
        ),
      ).toHaveLength(20);
      expect(result.current.error).toBeUndefined();
      expect(result.current.moreError).toBeUndefined();
      act(() => result.current.loadMore());
      expect(wire.pending).toHaveLength(0);
    } finally {
      cleanup();
      owner.dispose();
    }
  },
);

it.each([
  { query: "deploy", limit: 60, next: 4 },
  // Without text the read is newest-first history, which isn't reranked.
  { query: "before:2026-10-01", limit: 20, next: 2 },
])(
  "reads $limit hits first for $query when three ranked pages are asked for",
  async ({ query, limit, next: nextPage }) => {
    const emitter = createTelemetryEmitter();
    const off = emitter.subscribe("search", () => {}, {
      communities: ["https://relay.test"],
    });
    const observer = createSearchTelemetry(emitter);
    observer.update(
      "ranked",
      { community: "https://relay.test", scope: "global" },
      { queryText: query, filters: {}, sort: "relevance" },
    );
    const viewer = keypair();
    const relay = keypair();
    const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
    const discovery = [
      metadata(relay, "crew", "crew"),
      roster(relay, "crew", [viewer.pubkey]),
    ];
    const owner = createRelaySession({
      ...wire.transport,
      query(filters, signal) {
        if (filters.some((filter) => filter.kinds?.includes(9)))
          return wire.transport.query(filters, signal);
        return Promise.resolve(
          discovery.filter((event) =>
            filters.some((filter) => filter.kinds?.includes(event.kind)),
          ),
        );
      },
    });
    try {
      owner.session.channels.ensureList();
      await waitFor(() =>
        expect(owner.session.channels.get?.("crew")).toBeDefined(),
      );
      const { result } = renderHook(() =>
        useSearchMessages(
          owner.session,
          query,
          undefined,
          undefined,
          undefined,
          "relevance",
          3,
          () => observer.observe("ranked"),
        ),
      );
      await waitFor(() => expect(wire.pending).toHaveLength(1));
      const first = wire.next();
      expect(first.filters[0]?.limit).toBe(limit);
      if (query.startsWith("before:")) {
        expect(first.filters[0]).not.toHaveProperty("query_id");
        expect(first.filters[0]).not.toHaveProperty("attempt");
      } else
        expect(first.filters[0]).toMatchObject({
          query_id: expect.any(String),
          attempt: 1,
        });
      await act(async () =>
        first.respond(
          Array.from({ length: limit }, (_, index) =>
            message(viewer, "crew", `deploy ${index}`, 1700000000 + index),
          ),
        ),
      );
      await waitFor(() => expect(result.current.hasMore).toBe(true));
      expect(result.current.messages).toHaveLength(limit);
      act(() => result.current.loadMore());
      await waitFor(() => expect(wire.pending).toHaveLength(1));
      // Later pages keep the page size, so page n + 1 starts where the first
      // read ended.
      expect(wire.next().filters).toEqual([
        { ...first.filters[0], limit: 20, page: nextPage },
      ]);
    } finally {
      off();
      cleanup();
      owner.dispose();
    }
  },
);

it("marks hits that mention the viewer, as unread counts them", async () => {
  const viewer = keypair();
  const other = keypair();
  const relay = keypair();
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
  const discovery = [
    metadata(relay, "crew", "crew"),
    roster(relay, "crew", [viewer.pubkey, other.pubkey]),
  ];
  const owner = createRelaySession({
    ...wire.transport,
    archiveAuthority: relay.pubkey,
    query(filters, signal) {
      if (filters.some((filter) => filter.kinds?.includes(9)))
        return wire.transport.query(filters, signal);
      return Promise.resolve(
        discovery.filter((event) =>
          filters.some((filter) => filter.kinds?.includes(event.kind)),
        ),
      );
    },
  });
  // The relay p-tags a workflow's owner; only its explicit target mentions.
  const workflow = (text: string, created_at: number, mention: boolean) =>
    eventDto(
      message(relay, "crew", text, created_at, [
        ["buzz:workflow", "true"],
        ["buzz:workflow-owner", viewer.pubkey],
        ["p", viewer.pubkey],
        ...(mention ? [["buzz:workflow-mention", viewer.pubkey]] : []),
      ]),
    );
  try {
    owner.session.channels.ensureList();
    await waitFor(() =>
      expect(owner.session.channels.get?.("crew")).toBeDefined(),
    );
    const { result } = renderHook(() =>
      useSearchMessages(owner.session, "deploy"),
    );
    await waitFor(() => expect(wire.pending).toHaveLength(1));
    await act(async () =>
      wire
        .next()
        .respond([
          message(other, "crew", "deploy tagged", 1700000005, [
            ["p", viewer.pubkey],
          ]),
          message(other, "crew", "deploy other", 1700000004, [
            ["p", other.pubkey],
          ]),
          message(other, "crew", "deploy untagged", 1700000003),
          workflow("deploy owner attribution", 1700000002, false),
          workflow("deploy workflow mention", 1700000001, true),
        ]),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(
      result.current.messages.map(
        ({ preview, mentionsViewer, workflowOwnerId }) => [
          preview,
          mentionsViewer,
          workflowOwnerId,
        ],
      ),
    ).toEqual([
      ["deploy tagged", true, undefined],
      ["deploy other", undefined, undefined],
      ["deploy untagged", undefined, undefined],
      ["deploy owner attribution", undefined, viewer.pubkey],
      ["deploy workflow mention", true, viewer.pubkey],
    ]);
  } finally {
    cleanup();
    owner.dispose();
  }
});

it("shows one page when the wider first read exceeds the read budget", async () => {
  const viewer = keypair();
  const relay = keypair();
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
  const discovery = [
    metadata(relay, "crew", "crew"),
    roster(relay, "crew", [viewer.pubkey]),
  ];
  const owner = createRelaySession({
    ...wire.transport,
    query(filters, signal) {
      if (filters.some((filter) => filter.kinds?.includes(9)))
        return wire.transport.query(filters, signal);
      return Promise.resolve(
        discovery.filter((event) =>
          filters.some((filter) => filter.kinds?.includes(event.kind)),
        ),
      );
    },
  });
  try {
    owner.session.channels.ensureList();
    await waitFor(() =>
      expect(owner.session.channels.get?.("crew")).toBeDefined(),
    );
    const { result } = renderHook(() =>
      useSearchMessages(
        owner.session,
        "deploy",
        undefined,
        undefined,
        undefined,
        "relevance",
        3,
      ),
    );
    await waitFor(() => expect(wire.pending).toHaveLength(1));
    const wide = wire.next();
    expect(wide.filters[0]?.limit).toBe(60);
    // Sixty long messages are past the 8 MiB budget; twenty short ones fit.
    const long = "deploy ".repeat(20_000);
    await act(async () =>
      wide.respond(
        Array.from({ length: 60 }, (_, index) =>
          message(viewer, "crew", long, 1700000000 + index),
        ),
      ),
    );
    await waitFor(() => expect(wire.pending).toHaveLength(1));
    const narrow = wire.next();
    expect(narrow.filters).toEqual([{ ...wide.filters[0], limit: 20 }]);
    await act(async () =>
      narrow.respond(
        Array.from({ length: 20 }, (_, index) =>
          message(viewer, "crew", `deploy ${index}`, 1700000000 + index),
        ),
      ),
    );
    await waitFor(() => expect(result.current.messages).toHaveLength(20));
    expect(result.current.error).toBeUndefined();
    expect(result.current.hasMore).toBe(true);
    act(() => result.current.loadMore());
    await waitFor(() => expect(wire.pending).toHaveLength(1));
    expect(wire.next().filters).toEqual([
      { ...wide.filters[0], limit: 20, page: 2 },
    ]);
  } finally {
    cleanup();
    owner.dispose();
  }
});

it("shows the error without a narrower read when the wider first read fails otherwise", async () => {
  const viewer = keypair();
  const relay = keypair();
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
  const discovery = [
    metadata(relay, "crew", "crew"),
    roster(relay, "crew", [viewer.pubkey]),
  ];
  const owner = createRelaySession({
    ...wire.transport,
    query(filters, signal) {
      if (filters.some((filter) => filter.kinds?.includes(9)))
        return wire.transport.query(filters, signal);
      return Promise.resolve(
        discovery.filter((event) =>
          filters.some((filter) => filter.kinds?.includes(event.kind)),
        ),
      );
    },
  });
  try {
    owner.session.channels.ensureList();
    await waitFor(() =>
      expect(owner.session.channels.get?.("crew")).toBeDefined(),
    );
    const { result } = renderHook(() =>
      useSearchMessages(
        owner.session,
        "deploy",
        undefined,
        undefined,
        undefined,
        "relevance",
        3,
      ),
    );
    await waitFor(() => expect(wire.pending).toHaveLength(1));
    const wide = wire.next();
    expect(wide.filters[0]?.limit).toBe(60);
    // Only the read budget narrows the read: a relay that refuses this one
    // would refuse a smaller one too.
    await act(async () =>
      wide.fail(new ReadError("denied", "Relay read failed (403)", 403)),
    );
    await waitFor(() => expect(result.current.error).toBeDefined());
    expect(wire.pending).toHaveLength(0);
    expect(result.current.messages).toHaveLength(0);
  } finally {
    cleanup();
    owner.dispose();
  }
});

it("sends search_from: people across pages only when the relay advertises buzz-search-from and text is present", async () => {
  const relay = keypair(),
    viewer = keypair(),
    author = keypair();
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
  const discovery = [
    metadata(relay, "crew", "crew"),
    roster(relay, "crew", [viewer.pubkey, author.pubkey]),
  ];
  const makeSession = (searchFrom?: true) =>
    createRelaySession({
      ...wire.transport,
      ...(searchFrom ? { searchFrom } : {}),
      query(filters, signal) {
        if (filters.some((filter) => filter.kinds?.includes(9)))
          return wire.transport.query(filters, signal);
        return Promise.resolve(
          discovery.filter((event) =>
            filters.some((filter) => filter.kinds?.includes(event.kind)),
          ),
        );
      },
    });
  const supported = makeSession(true);
  try {
    supported.session.channels.ensureList();
    await waitFor(() =>
      expect(supported.session.channels.get?.("crew")).toBeDefined(),
    );
    const { result, rerender } = renderHook(
      ({ query }) => useSearchMessages(supported.session, query),
      { initialProps: { query: "from:people" } },
    );
    // Without search text, `search_from` would 400 on the relay; wait for words.
    expect(result.current.needsText).toBe(true);
    expect(wire.pending).toHaveLength(0);

    rerender({ query: "from:people deploy" });
    await waitFor(() => expect(wire.pending).toHaveLength(1));
    const page1 = wire.next();
    expect(page1.filters[0]).toMatchObject({
      search: "deploy",
      search_from: "people",
    });
    expect(page1.filters[0]).not.toHaveProperty("authors");
    await act(async () =>
      page1.respond(
        Array.from({ length: PAGE_SIZE }, (_, i) =>
          message(author, "crew", `deploy ${i}`, 1700000100 - i),
        ),
      ),
    );
    await waitFor(() => expect(result.current.hasMore).toBe(true));

    await act(async () => result.current.loadMore());
    await waitFor(() => expect(wire.pending).toHaveLength(1));
    const page2 = wire.next();
    expect(page2.filters[0]).toMatchObject({
      search: "deploy",
      search_from: "people",
      page: 2,
    });
    await act(async () => page2.respond([]));

    // `from:agents` and `from:agent` both send `search_from: "agents"`.
    rerender({ query: "from:agent deploy" });
    await waitFor(() => expect(wire.pending).toHaveLength(1));
    const agentSearch = wire.next();
    expect(agentSearch.filters[0]).toMatchObject({
      search: "deploy",
      search_from: "agents",
    });
    await act(async () => agentSearch.respond([]));
  } finally {
    cleanup();
    supported.dispose();
  }

  // An older relay without `buzz-search-from` never receives `search_from`.
  const legacy = makeSession(undefined);
  try {
    legacy.session.channels.ensureList();
    await waitFor(() =>
      expect(legacy.session.channels.get?.("crew")).toBeDefined(),
    );
    const { result } = renderHook(() =>
      useSearchMessages(legacy.session, "from:people deploy"),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(wire.pending).toHaveLength(0);
  } finally {
    cleanup();
    legacy.dispose();
  }
});
