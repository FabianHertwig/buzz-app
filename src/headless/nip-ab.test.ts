// @vitest-environment node
import * as nip44 from "nostr-tools/nip44";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  type Event,
} from "nostr-tools/pure";
import { bytesToHex, hexToBytes } from "nostr-tools/utils";
import { expect, it, vi } from "vitest";
import {
  deriveSas,
  deriveSessionId,
  deriveTranscriptHash,
  ecdhShared,
  MAX_CONTENT,
  pairAsTarget,
  parsePairingLink,
} from "./nip-ab";

// The spec's test vectors, as `crates/pairing/src/crypto.rs` pins them.
const secret = hexToBytes(
  "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2",
);
const source = hexToBytes(
  "7f4c11a9c9d1e3b5a7f2e4d6c8b0a2f4e6d8c0b2a4f6e8d0c2b4a6f8e0d2c4b5",
);
const target = hexToBytes(
  "3a5b7c9d1e3f5a7b9c1d3e5f7a9b1c3d5e7f9a1b3c5d7e9f1a3b5c7d9e1f3a5b",
);

it("test_spec_vectors_match", () => {
  const sourcePub = getPublicKey(source);
  const targetPub = getPublicKey(target);
  expect(sourcePub).toBe(
    "199e64ca60662cb2d6e91d16cb065be51ad74a6ee5f8c5b0fdc53d246611ed9a",
  );
  expect(targetPub).toBe(
    "89a9fa762105d0aee2b19678246fe7b823aabbc4f4bf691a1ce8a70fcd36d6e4",
  );
  const shared = ecdhShared(target, hexToBytes(sourcePub));
  expect(bytesToHex(shared)).toBe(
    "9b4b6d6990713d89d6d9982e506ee1bbcde6f05c54d9d2978696e8a7274d4408",
  );
  const sessionId = deriveSessionId(secret);
  expect(bytesToHex(sessionId)).toBe(
    "fb357d0f8e8d5a5ba3b2a91cb18c119e1567b07ffa38cdebb73e68df78f5a380",
  );
  const sas = deriveSas(shared, secret);
  expect(bytesToHex(sas.input)).toBe(
    "e8b03a329f3a0ac37fe7fbe929171e14b72812be67e33c5d6e193543c41798d3",
  );
  expect(sas.code).toBe("863346");
  expect(
    bytesToHex(
      deriveTranscriptHash(
        sessionId,
        hexToBytes(sourcePub),
        hexToBytes(targetPub),
        sas.input,
        secret,
      ),
    ),
  ).toBe("d662818ff8911fc60a2d025f8b8b4756107104e85888dd202d28db5ca2cf28d3");
});

it("test_bad_links_are_refused", () => {
  const pub = "1".repeat(64);
  const ok = `nostrpair://${pub}?secret=${"2".repeat(64)}&relay=${encodeURIComponent("wss://pair.example")}`;
  expect(parsePairingLink(ok).relays).toEqual(["wss://pair.example"]);
  for (const bad of [
    ok.replace("secret=", "secret=x"),
    ok.replace(/&relay=.*/, ""),
    ok.replace("wss%3A", "https%3A"),
    `${ok}&v=2`,
    `${ok}&x=${"a".repeat(2048)}`,
  ])
    expect(() => parsePairingLink(bad)).toThrow();
});

/** Plays the app's side of one pairing over a fake relay, sending `payload`
 * as the payload event's content once the target's offer arrives. */
async function pairWith(
  payload: (key: Uint8Array) => string | string[],
  outcome?: boolean,
) {
  const appKey = generateSecretKey();
  const pairSecret = generateSecretKey();
  const link = parsePairingLink(
    `nostrpair://${getPublicKey(appKey)}?secret=${bytesToHex(pairSecret)}&relay=wss://pair.example`,
  );
  const sent: { type: string; success?: boolean }[] = [];
  const socket = {
    readyState: WebSocket.OPEN,
    close() {},
    send(frame: string) {
      const [type, event] = JSON.parse(frame) as [string, Event];
      if (type !== "EVENT") return;
      const key = nip44.v2.utils.getConversationKey(appKey, event.pubkey);
      const message = JSON.parse(nip44.v2.decrypt(event.content, key));
      sent.push(message);
      // The relay takes `complete`, so the target closes without waiting.
      if (message.type === "complete")
        queueMicrotask(() =>
          socket.onmessage?.({ data: JSON.stringify(["OK", event.id, true]) }),
        );
      if (message.type !== "offer") return;
      const target = hexToBytes(event.pubkey);
      const sas = deriveSas(ecdhShared(appKey, target), pairSecret);
      const hash = deriveTranscriptHash(
        deriveSessionId(pairSecret),
        hexToBytes(getPublicKey(appKey)),
        target,
        sas.input,
        pairSecret,
      );
      const deliver = (content: string) =>
        socket.onmessage?.({
          data: JSON.stringify([
            "EVENT",
            "pair",
            finalizeEvent(
              {
                kind: 24134,
                created_at: Math.floor(Date.now() / 1000),
                tags: [["p", event.pubkey]],
                content,
              },
              appKey,
            ),
          ]),
        });
      queueMicrotask(() => {
        deliver(
          nip44.v2.encrypt(
            JSON.stringify({
              type: "sas-confirm",
              transcript_hash: bytesToHex(hash),
            }),
            key,
          ),
        );
        for (const content of [payload(key)].flat()) deliver(content);
      });
    },
    onopen: undefined as (() => void) | undefined,
    onmessage: undefined as ((event: { data: string }) => void) | undefined,
    onerror: undefined as (() => void) | undefined,
    onclose: undefined as (() => void) | undefined,
  };
  const receive = vi.fn(async () => outcome);
  const paired = pairAsTarget(link, {
    confirm: async () => true,
    receive,
    socket: () => {
      queueMicrotask(() => socket.onopen?.());
      return socket as unknown as WebSocket;
    },
  });
  return { stored: await paired.catch((error: Error) => error), receive, sent };
}

it("test_payload_under_content_bound_is_received", async () => {
  // The largest plaintext the payload may be encrypts to exactly the bound.
  const { stored, receive, sent } = await pairWith((key) => {
    const plain = JSON.stringify({ type: "payload", pad: "x".repeat(8165) });
    expect(plain).toHaveLength(8192);
    const content = nip44.v2.encrypt(plain, key);
    expect(content).toHaveLength(MAX_CONTENT);
    return content;
  }, true);
  expect(stored).toBe(true);
  expect(receive).toHaveBeenCalledOnce();
  expect(sent.at(-1)).toEqual({ type: "complete", success: true });
});

it("test_payload_over_content_bound_is_discarded_silently", async () => {
  const { stored, receive, sent } = await pairWith((key) => [
    nip44.v2.encrypt("x".repeat(8193), key),
    nip44.v2.encrypt(JSON.stringify({ type: "abort", reason: "x" }), key),
  ]);
  expect(stored).toBeInstanceOf(Error);
  expect(receive).not.toHaveBeenCalled();
  expect(sent.some((message) => message.type === "complete")).toBe(false);
});

it("test_unknown_outcome_sends_no_complete", async () => {
  const { stored, sent } = await pairWith(
    (key) => nip44.v2.encrypt(JSON.stringify({ type: "payload" }), key),
    undefined,
  );
  expect(stored).toBeUndefined();
  expect(sent.some((message) => message.type === "complete")).toBe(false);
});
