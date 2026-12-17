import { afterEach, describe, expect, it, vi } from "vitest";
import { type Channel, invoke } from "@tauri-apps/api/core";
import { schnorr } from "@noble/curves/secp256k1.js";
import { getEventHash } from "nostr-tools";
import { subscribeBrokerTraffic } from "./broker-live";
import { createEventVerifier, type FullEventVerifier } from "./events";
import { subscribeRelayTraffic, VERIFY_BATCH_SIZE } from "./live";
import { NativeSocket } from "./native-socket";
import { parseReadSnapshot } from "./read-state-snapshot";
import { keypair, message, signed, verifyTestSignatures } from "./testing";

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
    const verifyEvents = vi.fn<FullEventVerifier>(async (events) =>
      events.map(
        (item) =>
          getEventHash(item) === item.id &&
          schnorr.verify(
            Uint8Array.from(Buffer.from(item.sig, "hex")),
            Uint8Array.from(Buffer.from(item.id, "hex")),
            Uint8Array.from(Buffer.from(item.pubkey, "hex")),
          ),
      ),
    );
    const verifySigs = vi.fn(verifyTestSignatures);
    const verifier = createEventVerifier(verifySigs, 64, verifyEvents);

    expect(verifier.offloadsHash).toBe(true);
    const [first] = await verifier.settle([verifier.prepare(event)]);
    expect(first?.id).toBe(event.id);
    expect(verifyEvents).toHaveBeenCalledTimes(1);
    expect(verifySigs).not.toHaveBeenCalled();

    const [cached] = await verifier.settle([verifier.prepare(event)]);
    expect(cached?.id).toBe(event.id);
    expect(verifyEvents).toHaveBeenCalledTimes(1);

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
    const verifyEvents = vi.fn<FullEventVerifier>(async (events) => {
      for (const item of events) {
        if (
          hasLoneSurrogate(item.content) ||
          item.tags.some((tag) => tag.some(hasLoneSurrogate))
        ) {
          throw new Error("invalid args: lone leading surrogate in hex escape");
        }
      }
      return events.map((item) => getEventHash(item) === item.id);
    });
    const verifySigs = vi.fn(verifyTestSignatures);
    const verifier = createEventVerifier(verifySigs, 64, verifyEvents);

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
    expect(verifyEvents).toHaveBeenCalledTimes(1);
    expect(verifyEvents.mock.calls[0]?.[0].map((item) => item.id)).toEqual([
      validEvent.id,
    ]);
    expect(verifySigs).toHaveBeenCalledTimes(1);
    expect(verifySigs.mock.calls[0]?.[0]).toEqual([
      {
        id: validSurrogate.id,
        pubkey: validSurrogate.pubkey,
        sig: validSurrogate.sig,
      },
    ]);
  });

  it("admitVerified skips remote signature checks while still rejecting tampered event IDs", () => {
    const author = keypair();
    const valid = message(author, "general", "clean", 1_700_000_000);
    const tampered = { ...valid, content: "forged" };
    const verifySigs = vi.fn(verifyTestSignatures);
    const verifier = createEventVerifier(verifySigs, 64);

    const results = verifier.admitVerified([verifier.prepare(valid)]);
    expect(results[0]?.id).toBe(valid.id);
    expect(() => verifier.prepare(tampered)).toThrow(
      "Relay supplied a malformed or invalidly signed event",
    );
    expect(verifySigs).not.toHaveBeenCalled();

    const offloadedVerify = vi.fn<FullEventVerifier>(async () => []);
    const offloaded = createEventVerifier(verifySigs, 64, offloadedVerify);
    const offloadedResults = offloaded.admitVerified([
      offloaded.prepare(valid),
    ]);
    expect(offloadedResults[0]?.id).toBe(valid.id);
    expect(() =>
      offloaded.admitVerified([offloaded.prepare(tampered)]),
    ).toThrow("Relay supplied a malformed or invalidly signed event");
    expect(offloadedVerify).not.toHaveBeenCalled();
  });
});

describe("parseReadSnapshot offloaded verification and exact byte accounting", () => {
  it("offloads signature checks through EventVerifier and enforces READ_SNAPSHOT_BYTES", async () => {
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
    const verifyEvents = vi.fn<FullEventVerifier>(async (items) =>
      items.map((item) => getEventHash(item) === item.id),
    );
    const verifier = createEventVerifier(
      verifyTestSignatures,
      64,
      verifyEvents,
    );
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
      verifier,
    );
    expect(parsed).toHaveLength(8);
    expect(verifyEvents).toHaveBeenCalledTimes(1);
    expect(verifyEvents.mock.calls[0]?.[0]).toHaveLength(8);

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

    const oversized = signed(viewer, {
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
          events: [oversized],
        },
        viewer.pubkey,
        community,
        signal,
        verifier,
      ),
    ).rejects.toThrow("Complete read-state snapshot unavailable or mismatched");
  });
});

describe("live.ts VERIFY_BATCH_SIZE and delivery coalescing", () => {
  it("coalesces consecutive chat and aux events on the same channel while flushing before EOSE", async () => {
    expect(VERIFY_BATCH_SIZE).toBe(64);
    const viewer = keypair();
    const author = keypair();
    let socket:
      | {
          readyState: number;
          onopen: (() => void) | null;
          onmessage: ((event: MessageEvent) => void) | null;
          onerror: ((event: Event) => void) | null;
          onclose: ((event: CloseEvent) => void) | null;
          send: ReturnType<typeof vi.fn>;
          close: ReturnType<typeof vi.fn>;
        }
      | undefined;
    const sent: unknown[][] = [];
    const receivedBatches: Array<{ ids: string[]; phase: string }> = [];
    const verifyEvents = vi.fn<FullEventVerifier>(async (items) =>
      items.map((item) => getEventHash(item) === item.id),
    );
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
      () => {
        socket = {
          readyState: 1,
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          send: vi.fn((raw: string) => {
            sent.push(JSON.parse(raw));
          }),
          close: vi.fn(),
        };
        queueMicrotask(() => socket?.onopen?.());
        return socket as never;
      },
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
      await vi.waitFor(() => expect(socket).toBeDefined());
      socket?.onmessage?.(
        new MessageEvent("message", {
          data: JSON.stringify(["AUTH", "challenge-1"]),
        }),
      );
      await vi.waitFor(() =>
        expect(sent.some((frame) => frame[0] === "AUTH")).toBe(true),
      );
      const authFrame = sent.find((frame) => frame[0] === "AUTH");
      expect(authFrame).toBeDefined();
      const authId = (authFrame?.[1] as { id: string } | undefined)?.id ?? "";
      socket?.onmessage?.(
        new MessageEvent("message", {
          data: JSON.stringify(["OK", authId, true, ""]),
        }),
      );
      await vi.waitFor(() =>
        expect(
          sent.some(
            (frame) =>
              frame[0] === "REQ" && JSON.stringify(frame).includes('"general"'),
          ),
        ).toBe(true),
      );
      const channelReq = sent.find(
        (frame) =>
          frame[0] === "REQ" && JSON.stringify(frame).includes('"general"'),
      );
      expect(channelReq).toBeDefined();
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
        socket?.onmessage?.(
          new MessageEvent("message", { data: JSON.stringify(frame) }),
        );
      }

      await vi.waitFor(() => expect(receivedBatches.length).toBeGreaterThan(0));
      expect(receivedBatches).toEqual([
        { ids: [msg1.id, reaction.id, msg2.id], phase: "replay" },
      ]);
      expect(verifyEvents).toHaveBeenCalledTimes(1);
    } finally {
      subscription.dispose();
    }
  });

  it("flushes before receive on channel change so synchronous unsubscribe drops the next channel's event", async () => {
    const viewer = keypair();
    const author = keypair();
    let socket:
      | {
          readyState: number;
          onopen: (() => void) | null;
          onmessage: ((event: MessageEvent) => void) | null;
          onerror: ((event: Event) => void) | null;
          onclose: ((event: CloseEvent) => void) | null;
          send: ReturnType<typeof vi.fn>;
          close: ReturnType<typeof vi.fn>;
        }
      | undefined;
    const sent: unknown[][] = [];
    const receivedIds: string[] = [];
    const verifyEvents = vi.fn<FullEventVerifier>(async (items) =>
      items.map((item) => getEventHash(item) === item.id),
    );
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
      () => {
        socket = {
          readyState: 1,
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          send: vi.fn((raw: string) => {
            sent.push(JSON.parse(raw));
          }),
          close: vi.fn(),
        };
        queueMicrotask(() => socket?.onopen?.());
        return socket as never;
      },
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
      await vi.waitFor(() => expect(socket).toBeDefined());
      socket?.onmessage?.(
        new MessageEvent("message", {
          data: JSON.stringify(["AUTH", "challenge-batch"]),
        }),
      );
      await vi.waitFor(() =>
        expect(sent.some((frame) => frame[0] === "AUTH")).toBe(true),
      );
      const authFrame = sent.find((frame) => frame[0] === "AUTH");
      const authId = (authFrame?.[1] as { id: string } | undefined)?.id ?? "";
      socket?.onmessage?.(
        new MessageEvent("message", {
          data: JSON.stringify(["OK", authId, true, ""]),
        }),
      );
      await vi.waitFor(() =>
        expect(
          sent.some(
            (frame) =>
              frame[0] === "REQ" &&
              JSON.stringify(frame).includes('"ch-a"') &&
              JSON.stringify(frame).includes('"ch-b"'),
          ),
        ).toBe(true),
      );
      const batchReq = sent.find(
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
        socket?.onmessage?.(
          new MessageEvent("message", { data: JSON.stringify(frame) }),
        );
      }

      await vi.waitFor(() => expect(receivedIds).toContain(msgA.id));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(receivedIds).toEqual([msgA.id]);
    } finally {
      subscription.dispose();
    }
  });
});

describe("broker-live.ts attested stream skip, head-index drain, and coalescing", () => {
  it("skips redundant remote signature verification when X-Buzz-Live-Verified: 1 is set and coalesces bursts", async () => {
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
      vi.fn(
        async () =>
          new Response(stream, {
            status: 200,
            headers: {
              "Content-Type": "text/event-stream",
              "X-Buzz-Live-ID": "a".repeat(32),
              "X-Buzz-Live-Verified": "1",
            },
          }),
      ),
    );

    const verifySigs = vi.fn(verifyTestSignatures);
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
      verifySigs,
    );

    try {
      subscription.update(["general"], ["general"]);
      await vi.waitFor(() => expect(receivedIds).toHaveLength(150));
      expect(receivedIds).toEqual(events.map((event) => event.id));
      expect(receivedBatches).toEqual([64, 64, 22]);
      expect(verifySigs).not.toHaveBeenCalled();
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
      vi.fn(
        async () =>
          new Response(stream, {
            status: 200,
            headers: {
              "Content-Type": "text/event-stream",
              "X-Buzz-Live-ID": "b".repeat(32),
              "X-Buzz-Live-Verified": "1",
            },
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
        return new Response(stream, {
          status: 200,
          headers: {
            "Content-Type": "text/event-stream",
            "X-Buzz-Live-ID": "c".repeat(32),
            "X-Buzz-Live-Verified": "1",
          },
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
