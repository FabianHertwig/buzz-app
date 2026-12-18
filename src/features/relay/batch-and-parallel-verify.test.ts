import { afterEach, describe, expect, it, vi } from "vitest";
import { type Channel, invoke } from "@tauri-apps/api/core";
import { schnorr } from "@noble/curves/secp256k1.js";
import { getEventHash } from "nostr-tools";
import { subscribeBrokerTraffic } from "./broker-live";
import {
  createEventVerifier,
  type FullEventVerifier,
  type RelayEvent,
} from "./events";
import { subscribeRelayTraffic } from "./live";
import { NativeSocket } from "./native-socket";
import { parseReadSnapshot } from "./read-state-snapshot";
import {
  keypair,
  message,
  signed,
  unsigned,
  verifyTestSignatures,
} from "./testing";

vi.mock("@tauri-apps/api/core", () => {
  class MockChannel<T> {
    onmessage: ((message: T) => void) | null;
    constructor(onmessage?: (message: T) => void) {
      this.onmessage = onmessage ?? null;
    }
  }
  return {
    Channel: MockChannel,
    invoke: vi.fn(),
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.mocked(invoke).mockReset();
});

type MockLiveSocket = {
  readyState: number;
  onopen: (() => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  send: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
};

function createMockLiveSocket(onFrame?: (frame: unknown[]) => void) {
  let socket: MockLiveSocket | undefined;
  const sent: unknown[][] = [];
  const connect = () => {
    socket = {
      readyState: 1,
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
      send: vi.fn((raw: string) => {
        const frame = JSON.parse(raw) as unknown[];
        sent.push(frame);
        onFrame?.(frame);
      }),
      close: vi.fn(),
    };
    queueMicrotask(() => socket?.onopen?.());
    return socket as never;
  };
  const deliver = (frame: unknown[]) => {
    socket?.onmessage?.(
      new MessageEvent("message", { data: JSON.stringify(frame) }),
    );
  };
  const authenticate = async (challenge: string) => {
    await vi.waitFor(() => expect(socket).toBeDefined());
    deliver(["AUTH", challenge]);
    await vi.waitFor(() =>
      expect(sent.some((frame) => frame[0] === "AUTH")).toBe(true),
    );
    const authFrame = sent.find((frame) => frame[0] === "AUTH");
    const authId = (authFrame?.[1] as { id: string } | undefined)?.id ?? "";
    deliver(["OK", authId, true, ""]);
  };
  return { connect, deliver, authenticate, sent };
}

function basicStreamResponse(
  stream: ReadableStream<Uint8Array>,
  headers: Record<string, string>,
): Response {
  const response = new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      ...headers,
    },
  });
  Object.defineProperty(response, "type", { value: "basic" });
  return response;
}

function forgedEvent(channelId: string, content: string, createdAt: number) {
  const draft = {
    pubkey: "a".repeat(64),
    created_at: createdAt,
    kind: 9,
    tags: [["h", channelId]],
    content,
  };
  return {
    ...draft,
    id: getEventHash(draft),
    sig: "0".repeat(128),
  };
}

describe("NativeSocket text-batch delivery", () => {
  it("delivers text-batch frames in FIFO order and stops if closed mid-batch", async () => {
    let channel: Channel<unknown> | undefined;
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === "relay_socket_connect") {
        channel = (args as { onEvent: Channel<unknown> }).onEvent;
        return "native";
      }
      return undefined;
    });

    const socket = new NativeSocket("wss://relay.example.com");
    const received: string[] = [];
    socket.onmessage = (event) => {
      received.push(String(event.data));
      if (received.length === 2) socket.close();
    };

    await vi.waitFor(() => expect(channel).toBeDefined());
    channel?.onmessage?.({
      type: "text-batch",
      frames: ["frame-1", "frame-2", "frame-3"],
    });
    expect(received).toEqual(["frame-1", "frame-2"]);
  });
});

describe("EventVerifier full-event offload and broker attestation", () => {
  it("offloads SHA-256 and BIP-340 on misses and still rejects tampered content on cache hits", async () => {
    const author = keypair();
    const event = message(author, "general", "hello", 1_700_000_000);
    const verifyEvents: FullEventVerifier = async (events) =>
      events.map(
        (item) =>
          getEventHash(item) === item.id &&
          schnorr.verify(
            Uint8Array.from(Buffer.from(item.sig, "hex")),
            Uint8Array.from(Buffer.from(item.id, "hex")),
            Uint8Array.from(Buffer.from(item.pubkey, "hex")),
          ),
      );
    const verifier = createEventVerifier(
      verifyTestSignatures,
      64,
      verifyEvents,
    );

    const [first] = await verifier.settle([verifier.prepare(event)]);
    expect(first?.id).toBe(event.id);

    const [cached] = await verifier.settle([verifier.prepare(event)]);
    expect(cached?.id).toBe(event.id);

    const tampered = { ...event, content: "tampered" };
    const [rejected] = await verifier.settle([verifier.prepare(tampered)]);
    expect(rejected).toBeUndefined();
  });

  it("isolates lone UTF-16 surrogates from full-event IPC so one malformed event cannot fail a batch", async () => {
    const author = keypair();
    const validEvent = message(author, "general", "clean 🎉", 1_700_000_000);
    const validSurrogate = message(
      author,
      "general",
      "pair-\ud800-tail",
      1_700_000_001,
    );
    const badSurrogate = {
      ...validEvent,
      id: "1".repeat(64),
      content: "lone-\ud800",
    };
    const badTagSurrogate = {
      ...validEvent,
      id: "2".repeat(64),
      tags: [
        ["h", "general"],
        ["t", "lone-\udc00"],
      ],
    };
    const hasLoneSurrogate = (value: string) => {
      for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdfff) {
          if (code > 0xdbff || i + 1 >= value.length) return true;
          const next = value.charCodeAt(i + 1);
          if (next < 0xdc00 || next > 0xdfff) return true;
          i++;
        }
      }
      return false;
    };
    const verifyEvents: FullEventVerifier = async (events) => {
      for (const item of events) {
        if (
          hasLoneSurrogate(item.content) ||
          item.tags.some((tag) => tag.some(hasLoneSurrogate))
        ) {
          throw new Error("invalid args: lone leading surrogate in hex escape");
        }
      }
      return events.map((item) => getEventHash(item) === item.id);
    };
    const verifier = createEventVerifier(
      verifyTestSignatures,
      64,
      verifyEvents,
    );

    const results = await verifier.settle([
      verifier.prepare(validEvent),
      verifier.prepare(badSurrogate),
      verifier.prepare(validSurrogate),
      verifier.prepare(badTagSurrogate),
    ]);
    expect(results.map((item) => item?.id)).toEqual([
      validEvent.id,
      undefined,
      validSurrogate.id,
      undefined,
    ]);
  });

  it("admitVerified rejects tampered event IDs and never populates the proof cache", async () => {
    const author = keypair();
    const valid = message(author, "general", "clean", 1_700_000_000);
    const tampered = { ...valid, content: "forged" };
    const forged = forgedEvent("general", "zero-sig", 1_700_000_001);
    const verifier = createEventVerifier(verifyTestSignatures, 64);

    const results = verifier.admitVerified([verifier.prepare(valid)]);
    expect(results[0]?.id).toBe(valid.id);
    expect(() => verifier.prepare(tampered)).toThrow(
      "Relay supplied a malformed or invalidly signed event",
    );

    const admittedForged = verifier.admitVerified([verifier.prepare(forged)]);
    expect(admittedForged[0]?.id).toBe(forged.id);
    const [rechecked] = await verifier.settle([verifier.prepare(forged)]);
    expect(rechecked).toBeUndefined();

    const offloaded = createEventVerifier(
      verifyTestSignatures,
      64,
      async (items) =>
        items.map(
          (item) =>
            getEventHash(item) === item.id &&
            schnorr.verify(
              Uint8Array.from(Buffer.from(item.sig, "hex")),
              Uint8Array.from(Buffer.from(item.id, "hex")),
              Uint8Array.from(Buffer.from(item.pubkey, "hex")),
            ),
        ),
    );
    expect(offloaded.admitVerified([offloaded.prepare(valid)])[0]?.id).toBe(
      valid.id,
    );
    expect(() =>
      offloaded.admitVerified([offloaded.prepare(tampered)]),
    ).toThrow("Relay supplied a malformed or invalidly signed event");

    offloaded.admitVerified([offloaded.prepare(forged)]);
    const [offloadedRechecked] = await offloaded.settle([
      offloaded.prepare(forged),
    ]);
    expect(offloadedRechecked).toBeUndefined();
  });
});

describe("parseReadSnapshot offloaded verification and exact byte accounting", () => {
  it("verifies snapshots through a shared verifier and rejects oversized UTF-8 and lone-surrogate payloads", async () => {
    const viewer = keypair();
    const community = "community-1";
    const snapshotId = "a".repeat(64);
    const events = Array.from({ length: 8 }, (_, index) =>
      signed(viewer, {
        kind: 30078,
        created_at: 1_700_000_000 + index,
        tags: [
          ["d", `buzz:read-state:v1:${community}:ch-${index}`],
          ["t", "read-state"],
        ],
        content: `payload-${index}`,
      }),
    );
    const verifier = createEventVerifier(
      verifyTestSignatures,
      64,
      async (items) =>
        items.map(
          (item) =>
            getEventHash(item) === item.id &&
            schnorr.verify(
              Uint8Array.from(Buffer.from(item.sig, "hex")),
              Uint8Array.from(Buffer.from(item.id, "hex")),
              Uint8Array.from(Buffer.from(item.pubkey, "hex")),
            ),
        ),
    );
    const verifySnapshot = async (
      items: readonly unknown[],
      verifySignal?: AbortSignal,
    ): Promise<RelayEvent[]> => {
      const prepared = items.map((item) => verifier.prepare(item));
      const settled = await verifier.settle(prepared, verifySignal);
      return settled.map((item) => {
        if (!item)
          throw new Error(
            "Relay supplied a malformed or invalidly signed event",
          );
        return item;
      });
    };
    const signal = new AbortController().signal;

    const parsed = await parseReadSnapshot(
      {
        read_state_snapshot: 1,
        complete: true,
        pubkey: viewer.pubkey,
        community_id: community,
        snapshot_id: snapshotId,
        events,
      },
      viewer.pubkey,
      community,
      signal,
      verifySnapshot,
    );
    expect(parsed).toHaveLength(8);

    const fallback = await parseReadSnapshot(
      {
        read_state_snapshot: 1,
        complete: true,
        pubkey: viewer.pubkey,
        community_id: community,
        snapshot_id: snapshotId,
        events: events.slice(0, 2),
      },
      viewer.pubkey,
      community,
      signal,
    );
    expect(fallback).toHaveLength(2);

    const oversizedUtf8 = signed(viewer, {
      kind: 30078,
      created_at: 1_700_000_999,
      tags: [
        ["d", `buzz:read-state:v1:${community}:huge`],
        ["t", "read-state"],
      ],
      content: "é".repeat(5 * 1024 * 1024),
    });
    await expect(
      parseReadSnapshot(
        {
          read_state_snapshot: 1,
          complete: true,
          pubkey: viewer.pubkey,
          community_id: community,
          snapshot_id: snapshotId,
          events: [oversizedUtf8],
        },
        viewer.pubkey,
        community,
        signal,
        verifySnapshot,
      ),
    ).rejects.toThrow("Complete read-state snapshot unavailable or mismatched");

    const oversizedLoneSurrogates = signed(viewer, {
      kind: 30078,
      created_at: 1_700_001_000,
      tags: [
        ["d", `buzz:read-state:v1:${community}:surrogates`],
        ["t", "read-state"],
      ],
      content: "\ud800".repeat(1_500_000),
    });
    await expect(
      parseReadSnapshot(
        {
          read_state_snapshot: 1,
          complete: true,
          pubkey: viewer.pubkey,
          community_id: community,
          snapshot_id: snapshotId,
          events: [oversizedLoneSurrogates],
        },
        viewer.pubkey,
        community,
        signal,
        verifySnapshot,
      ),
    ).rejects.toThrow("Complete read-state snapshot unavailable or mismatched");
    await expect(
      parseReadSnapshot(
        {
          read_state_snapshot: 1,
          complete: true,
          pubkey: viewer.pubkey,
          community_id: community,
          snapshot_id: snapshotId,
          events: [oversizedLoneSurrogates],
        },
        viewer.pubkey,
        community,
        signal,
      ),
    ).rejects.toThrow("Complete read-state snapshot unavailable or mismatched");
  });
});

describe("live.ts delivery coalescing", () => {
  it("coalesces consecutive chat and aux events on the same channel while flushing before EOSE", async () => {
    const viewer = keypair();
    const author = keypair();
    const mock = createMockLiveSocket();
    const receivedBatches: Array<{ ids: string[]; phase: string }> = [];
    const verifyEvents: FullEventVerifier = async (items) =>
      items.map((item) => getEventHash(item) === item.id);
    const subscription = subscribeRelayTraffic(
      "wss://relay.example.com",
      async (template) => signed(viewer, template),
      viewer.pubkey,
      {
        state: () => {},
        receive: (events, provenance) => {
          receivedBatches.push({
            ids: events.map((event) => event.id),
            phase: provenance?.phase ?? "",
          });
        },
        established: () => {},
        denied: () => {},
      },
      verifyTestSignatures,
      mock.connect,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      verifyEvents,
    );

    try {
      subscription.update(["general"], ["general"]);
      await mock.authenticate("challenge-1");
      await vi.waitFor(() =>
        expect(
          mock.sent.some(
            (frame) =>
              frame[0] === "REQ" && JSON.stringify(frame).includes('"general"'),
          ),
        ).toBe(true),
      );
      const channelReq = mock.sent.find(
        (frame) =>
          frame[0] === "REQ" && JSON.stringify(frame).includes('"general"'),
      );
      const wire = channelReq?.[1] as string;

      const msg1 = message(author, "general", "first", 1_700_000_001);
      const reaction = signed(author, {
        kind: 7,
        created_at: 1_700_000_002,
        tags: [
          ["h", "general"],
          ["e", msg1.id],
        ],
        content: "+",
      });
      const msg2 = message(author, "general", "second", 1_700_000_003);

      for (const frame of [
        ["EVENT", wire, msg1],
        ["EVENT", wire, reaction],
        ["EVENT", wire, msg2],
        ["EOSE", wire],
      ]) {
        mock.deliver(frame);
      }

      await vi.waitFor(() => expect(receivedBatches.length).toBeGreaterThan(0));
      expect(receivedBatches).toEqual([
        { ids: [msg1.id, reaction.id, msg2.id], phase: "replay" },
      ]);
    } finally {
      subscription.dispose();
    }
  });

  it("flushes before receive on channel change so synchronous unsubscribe drops the next channel's event", async () => {
    const viewer = keypair();
    const author = keypair();
    const mock = createMockLiveSocket();
    const receivedIds: string[] = [];
    const verifyEvents: FullEventVerifier = async (items) =>
      items.map((item) => getEventHash(item) === item.id);
    let subscription: ReturnType<typeof subscribeRelayTraffic> | undefined;
    subscription = subscribeRelayTraffic(
      "wss://relay.example.com",
      async (template) => signed(viewer, template),
      viewer.pubkey,
      {
        state: () => {},
        receive: (events) => {
          for (const event of events) receivedIds.push(event.id);
          if (receivedIds.length === 1) {
            subscription?.update(["ch-a"], ["ch-a"]);
          }
        },
        established: () => {},
        denied: () => {},
      },
      verifyTestSignatures,
      mock.connect,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      verifyEvents,
    );

    try {
      subscription.update(["ch-a", "ch-b"], ["ch-a", "ch-b"]);
      await mock.authenticate("challenge-batch");
      await vi.waitFor(() =>
        expect(
          mock.sent.some(
            (frame) =>
              frame[0] === "REQ" &&
              JSON.stringify(frame).includes('"ch-a"') &&
              JSON.stringify(frame).includes('"ch-b"'),
          ),
        ).toBe(true),
      );
      const batchReq = mock.sent.find(
        (frame) =>
          frame[0] === "REQ" &&
          JSON.stringify(frame).includes('"ch-a"') &&
          JSON.stringify(frame).includes('"ch-b"'),
      );
      const wire = batchReq?.[1] as string;

      const msgA = message(author, "ch-a", "stay", 1_700_000_010);
      const msgB = message(author, "ch-b", "unsubscribed", 1_700_000_011);

      for (const frame of [
        ["EVENT", wire, msgA],
        ["EVENT", wire, msgB],
      ]) {
        mock.deliver(frame);
      }

      await vi.waitFor(() => expect(receivedIds).toContain(msgA.id));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(receivedIds).toEqual([msgA.id]);
    } finally {
      subscription.dispose();
    }
  });

  it("delivers 44100 membership grants to receive before re-subscribing the granted channel", async () => {
    const viewer = keypair();
    const relayAdmin = keypair();
    const timeline: string[] = [];
    let trackingRegrant = false;
    const mock = createMockLiveSocket((frame) => {
      if (
        trackingRegrant &&
        frame[0] === "REQ" &&
        JSON.stringify(frame).includes('"general"')
      ) {
        timeline.push("regrant-req");
      }
    });
    const verifyEvents: FullEventVerifier = async (items) =>
      items.map((item) => getEventHash(item) === item.id);
    const subscription = subscribeRelayTraffic(
      "wss://relay.example.com",
      async (template) => signed(viewer, template),
      viewer.pubkey,
      {
        state: () => {},
        receive: (events) => {
          for (const event of events) timeline.push(`receive:${event.id}`);
        },
        established: () => {},
        denied: () => {},
      },
      verifyTestSignatures,
      mock.connect,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      verifyEvents,
    );

    try {
      subscription.update(["general"], ["general"]);
      await mock.authenticate("challenge-grant");
      await vi.waitFor(() => {
        expect(
          mock.sent.some(
            (frame) =>
              frame[0] === "REQ" && JSON.stringify(frame).includes('"general"'),
          ),
        ).toBe(true);
        expect(
          mock.sent.some(
            (frame) =>
              frame[0] === "REQ" && JSON.stringify(frame).includes("44100"),
          ),
        ).toBe(true);
      });
      const channelReqs = mock.sent.filter(
        (frame) =>
          frame[0] === "REQ" && JSON.stringify(frame).includes('"general"'),
      );
      const membershipReq = mock.sent.find(
        (frame) =>
          frame[0] === "REQ" && JSON.stringify(frame).includes("44100"),
      );
      const channelWire = channelReqs[0]?.[1] as string;
      const membershipWire = membershipReq?.[1] as string;
      for (const req of mock.sent.filter((frame) => frame[0] === "REQ")) {
        mock.deliver(["EOSE", req[1]]);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));

      trackingRegrant = true;
      const priorEvent = message(relayAdmin, "general", "prior", 1_700_000_020);
      const grantEvent = signed(relayAdmin, {
        kind: 44100,
        created_at: 1_700_000_021,
        tags: [
          ["h", "general"],
          ["p", viewer.pubkey],
        ],
        content: "",
      });
      mock.deliver(["EVENT", channelWire, priorEvent]);
      mock.deliver(["EVENT", membershipWire, grantEvent]);

      await vi.waitFor(() => expect(timeline).toContain("regrant-req"));
      expect(
        timeline.indexOf(`receive:${priorEvent.id}`),
      ).toBeGreaterThanOrEqual(0);
      expect(timeline.indexOf(`receive:${grantEvent.id}`)).toBeGreaterThan(
        timeline.indexOf(`receive:${priorEvent.id}`),
      );
      expect(timeline.indexOf(`receive:${grantEvent.id}`)).toBeLessThan(
        timeline.indexOf("regrant-req"),
      );
    } finally {
      subscription.dispose();
    }
  });
});

describe("broker-live.ts attested stream trust, message frames, and queue compaction", () => {
  it("skips remote signature verification for opted-in same-origin basic streams and coalesces bursts", async () => {
    const author = keypair();
    const events = Array.from({ length: 150 }, (_, index) =>
      message(author, "general", `burst-${index}`, 1_700_000_000 + index),
    );
    const ssePayload = events
      .map(
        (event) =>
          `event: traffic\ndata: ${JSON.stringify({
            event,
            provenance: { phase: "replay", channelId: "general" },
            interestRevision: 1,
          })}\n\n`,
      )
      .join("");

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(ssePayload));
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        basicStreamResponse(stream, {
          "X-Buzz-Live-ID": "a".repeat(32),
          "X-Buzz-Live-Verified": "1",
        }),
      ),
    );

    const rejectAll = async (claims: readonly unknown[]) =>
      claims.map(() => false);
    const receivedBatches: number[] = [];
    const receivedIds: string[] = [];
    const subscription = subscribeBrokerTraffic(
      "/api/relay",
      {
        state: () => {},
        receive: (batch) => {
          receivedBatches.push(batch.length);
          for (const event of batch) receivedIds.push(event.id);
        },
        established: () => {},
        denied: () => {},
      },
      rejectAll,
      { trustHostVerification: true },
    );

    try {
      subscription.update(["general"], ["general"]);
      await vi.waitFor(() => expect(receivedIds).toHaveLength(150));
      expect(receivedIds).toEqual(events.map((event) => event.id));
      expect(receivedBatches.length).toBeLessThan(150);
    } finally {
      subscription.dispose();
    }
  });

  it("rejects forged zero-signature events when X-Buzz-Live-Verified lacks explicit same-origin basic trust", async () => {
    const author = keypair();
    const forged = forgedEvent("general", "forged-payload", 1_700_000_001);
    const valid = message(author, "general", "valid-sentinel", 1_700_000_002);
    const ssePayload = [forged, valid]
      .map(
        (event) =>
          `event: traffic\ndata: ${JSON.stringify({
            event,
            provenance: { phase: "live", channelId: "general" },
            interestRevision: 1,
          })}\n\n`,
      )
      .join("");
    const encoder = new TextEncoder();

    const cases: Array<{
      endpoint: string;
      options?: { trustHostVerification?: boolean };
      responseType: "basic" | "default";
    }> = [
      {
        endpoint: "https://untrusted.example/api/relay",
        options: { trustHostVerification: true },
        responseType: "basic",
      },
      {
        endpoint: "/api/relay",
        responseType: "basic",
      },
      {
        endpoint: "/api/relay",
        options: { trustHostVerification: true },
        responseType: "default",
      },
    ];

    for (const testCase of cases) {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(ssePayload));
        },
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          if (testCase.responseType === "basic") {
            return basicStreamResponse(stream, {
              "X-Buzz-Live-ID": "d".repeat(32),
              "X-Buzz-Live-Verified": "1",
            });
          }
          return new Response(stream, {
            status: 200,
            headers: {
              "Content-Type": "text/event-stream",
              "X-Buzz-Live-ID": "d".repeat(32),
              "X-Buzz-Live-Verified": "1",
            },
          });
        }),
      );

      const receivedIds: string[] = [];
      const errors: string[] = [];
      const subscription = subscribeBrokerTraffic(
        testCase.endpoint,
        {
          state: (next) => {
            if (next.error) errors.push(next.error);
          },
          receive: (batch) => {
            for (const event of batch) receivedIds.push(event.id);
          },
          established: () => {},
          denied: () => {},
        },
        verifyTestSignatures,
        testCase.options,
      );

      try {
        subscription.update(["general"], ["general"]);
        await vi.waitFor(() =>
          expect(
            errors.some((error) =>
              error.includes("malformed or invalidly signed event"),
            ),
          ).toBe(true),
        );
        expect(receivedIds).toEqual([]);
      } finally {
        subscription.dispose();
      }
    }
  });

  it("re-verifies events after reconnect omits X-Buzz-Live-Verified instead of trusting prior header admissions", async () => {
    const forged = forgedEvent("general", "forged-once", 1_700_000_010);
    const encoder = new TextEncoder();
    const frame = (event: unknown) =>
      `event: traffic\ndata: ${JSON.stringify({
        event,
        provenance: { phase: "live", channelId: "general" },
        interestRevision: 1,
      })}\n\n`;

    let streamCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input) => {
        if (String(input).endsWith("/stream-interests")) {
          return Response.json({});
        }
        streamCalls++;
        if (streamCalls === 1) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(frame(forged)));
              controller.close();
            },
          });
          return basicStreamResponse(stream, {
            "X-Buzz-Live-ID": "e".repeat(32),
            "X-Buzz-Live-Verified": "1",
          });
        }
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(frame(forged)));
          },
        });
        return basicStreamResponse(stream, {
          "X-Buzz-Live-ID": "f".repeat(32),
        });
      }),
    );

    const receivedIds: string[] = [];
    const errors: string[] = [];
    const subscription = subscribeBrokerTraffic(
      "/api/relay",
      {
        state: (next) => {
          if (next.error) errors.push(next.error);
        },
        receive: (batch) => {
          for (const event of batch) receivedIds.push(event.id);
        },
        established: () => {},
        denied: () => {},
      },
      verifyTestSignatures,
      { trustHostVerification: true },
    );

    try {
      subscription.update(["general"], ["general"]);
      await vi.waitFor(
        () =>
          expect(
            errors.some((error) =>
              error.includes("malformed or invalidly signed event"),
            ),
          ).toBe(true),
        { timeout: 5_000 },
      );
      expect(streamCalls).toBeGreaterThanOrEqual(2);
      expect(receivedIds).toEqual([forged.id]);
    } finally {
      subscription.dispose();
    }
  });

  it("coalesces message frames and isolates excluded kinds and typing frames", async () => {
    const author = keypair();
    const msg1 = message(author, "general", "m1", 1_700_000_001);
    const msg2 = message(author, "general", "m2", 1_700_000_002);
    const revoke = signed(author, {
      kind: 39002,
      created_at: 1_700_000_003,
      tags: [["d", "general"]],
      content: "",
    });
    const msg3 = message(author, "general", "m3", 1_700_000_004);
    const typing = signed(author, {
      kind: 20002,
      created_at: 1_700_000_005,
      tags: [["h", "general"]],
      content: "",
    });
    const msg4 = message(author, "general", "m4", 1_700_000_006);
    const ssePayload = [msg1, msg2, revoke, msg3, typing, msg4]
      .map((event) => `data: ${JSON.stringify(event)}\n\n`)
      .join("");

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(ssePayload));
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        basicStreamResponse(stream, {
          "X-Buzz-Live-ID": "1".repeat(32),
          "X-Buzz-Live-Verified": "1",
        }),
      ),
    );

    const receivedBatches: string[][] = [];
    const subscription = subscribeBrokerTraffic(
      "/api/relay",
      {
        state: () => {},
        receive: (batch) => {
          receivedBatches.push(batch.map((event) => event.id));
        },
        established: () => {},
        denied: () => {},
      },
      verifyTestSignatures,
      { trustHostVerification: true },
    );

    try {
      subscription.update(["general"], ["general"]);
      await vi.waitFor(() => expect(receivedBatches.flat()).toHaveLength(6));
      expect(receivedBatches).toEqual([
        [msg1.id, msg2.id],
        [revoke.id],
        [msg3.id],
        [typing.id],
        [msg4.id],
      ]);
    } finally {
      subscription.dispose();
    }
  });

  it("drains and compacts queues larger than 2048 frames in FIFO order", async () => {
    const author = keypair();
    const total = 2_200;
    const events = Array.from({ length: total }, (_, index) =>
      unsigned(author, {
        kind: 9,
        content: `q-${index}`,
        created_at: 1_700_000_000 + index,
        tags: [["h", "general"]],
      }),
    );
    const encoder = new TextEncoder();
    const chunkSize = 550;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let offset = 0; offset < total; offset += chunkSize) {
          const slice = events.slice(offset, offset + chunkSize);
          const payload = slice
            .map(
              (event) =>
                `event: traffic\ndata: ${JSON.stringify({
                  event,
                  provenance: { phase: "replay", channelId: "general" },
                  interestRevision: 1,
                })}\n\n`,
            )
            .join("");
          controller.enqueue(encoder.encode(payload));
        }
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        basicStreamResponse(stream, {
          "X-Buzz-Live-ID": "2".repeat(32),
          "X-Buzz-Live-Verified": "1",
        }),
      ),
    );

    const receivedIds: string[] = [];
    const subscription = subscribeBrokerTraffic(
      "/api/relay",
      {
        state: () => {},
        receive: (batch) => {
          for (const event of batch) receivedIds.push(event.id);
        },
        established: () => {},
        denied: () => {},
      },
      verifyTestSignatures,
      { trustHostVerification: true },
    );

    try {
      subscription.update(["general"], ["general"]);
      await vi.waitFor(() => expect(receivedIds).toHaveLength(total), {
        timeout: 4_000,
      });
      expect(receivedIds).toEqual(events.map((event) => event.id));
    } finally {
      subscription.dispose();
    }
  });

  it("isolates COALESCE_EXCLUDED_KINDS and typing frames onto separate delivery boundaries", async () => {
    const author = keypair();
    const msg1 = message(author, "general", "before-revoke", 1_700_000_001);
    const revoke = signed(author, {
      kind: 39002,
      created_at: 1_700_000_002,
      tags: [["d", "general"]],
      content: "",
    });
    const msg2 = message(author, "general", "after-revoke", 1_700_000_003);
    const typing = signed(author, {
      kind: 20002,
      created_at: 1_700_000_004,
      tags: [["h", "general"]],
      content: "",
    });
    const msg3 = message(author, "general", "after-typing", 1_700_000_005);
    const ssePayload = [msg1, revoke, msg2, typing, msg3]
      .map(
        (event) =>
          `event: traffic\ndata: ${JSON.stringify({
            event,
            provenance: { phase: "live", channelId: "general" },
            interestRevision: 1,
          })}\n\n`,
      )
      .join("");

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(ssePayload));
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        basicStreamResponse(stream, {
          "X-Buzz-Live-ID": "b".repeat(32),
          "X-Buzz-Live-Verified": "1",
        }),
      ),
    );

    const receivedBatches: string[][] = [];
    const subscription = subscribeBrokerTraffic(
      "/api/relay",
      {
        state: () => {},
        receive: (batch) => {
          receivedBatches.push(batch.map((event) => event.id));
        },
        established: () => {},
        denied: () => {},
      },
      verifyTestSignatures,
      { trustHostVerification: true },
    );

    try {
      subscription.update(["general"], ["general"]);
      await vi.waitFor(() => expect(receivedBatches.flat()).toHaveLength(5));
      expect(receivedBatches).toEqual([
        [msg1.id],
        [revoke.id],
        [msg2.id],
        [typing.id],
        [msg3.id],
      ]);
    } finally {
      subscription.dispose();
    }
  });

  it("re-checks channel subscription after flushing a previous channel so synchronous unsubscribe drops the next event", async () => {
    const author = keypair();
    const msgA = message(author, "ch-a", "stay", 1_700_000_010);
    const msgB = message(author, "ch-b", "unsubscribed", 1_700_000_011);
    const ssePayload = [
      { event: msgA, channelId: "ch-a" },
      { event: msgB, channelId: "ch-b" },
    ]
      .map(
        ({ event, channelId }) =>
          `event: traffic\ndata: ${JSON.stringify({
            event,
            provenance: { phase: "live", channelId },
            interestRevision: 1,
          })}\n\n`,
      )
      .join("");

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(ssePayload));
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input) => {
        if (String(input).endsWith("/stream-interests"))
          return Response.json({});
        return basicStreamResponse(stream, {
          "X-Buzz-Live-ID": "c".repeat(32),
          "X-Buzz-Live-Verified": "1",
        });
      }),
    );

    const receivedIds: string[] = [];
    let subscription: ReturnType<typeof subscribeBrokerTraffic> | undefined;
    subscription = subscribeBrokerTraffic(
      "/api/relay",
      {
        state: () => {},
        receive: (batch) => {
          for (const event of batch) receivedIds.push(event.id);
          if (receivedIds.length === 1) {
            subscription?.update(["ch-a"], ["ch-a"]);
          }
        },
        established: () => {},
        denied: () => {},
      },
      verifyTestSignatures,
      { trustHostVerification: true },
    );

    try {
      subscription.update(["ch-a", "ch-b"], ["ch-a", "ch-b"]);
      await vi.waitFor(() => expect(receivedIds).toContain(msgA.id));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(receivedIds).toEqual([msgA.id]);
    } finally {
      subscription.dispose();
    }
  });
});
