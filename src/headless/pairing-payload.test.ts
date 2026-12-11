import { schnorr } from "@noble/curves/secp256k1.js";
import { nip19 } from "nostr-tools";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { bytesToHex } from "nostr-tools/utils";
import { describe, expect, it } from "vitest";
import { readPairingPayload, REMOTE_AGENTS_APP } from "./pairing-payload";

const ownerKey = generateSecretKey();

async function entry(name = "Ada", owner = ownerKey) {
  const secret = generateSecretKey();
  const pubkey = getPublicKey(secret);
  const conditions = "";
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`nostr:agent-auth:${pubkey}:${conditions}`),
    ),
  );
  const sig = bytesToHex(schnorr.sign(digest, owner));
  return {
    pubkey,
    nsec: nip19.nsecEncode(secret),
    auth: ["auth", getPublicKey(owner), conditions, sig],
    name,
    tool: "buzz.goose/goose",
  };
}
const wrap = (inner: unknown) =>
  JSON.stringify({
    type: "payload",
    payload_type: "custom",
    payload: JSON.stringify(inner),
  });
const payload = (agents: unknown[], extra = {}) =>
  wrap({ app: REMOTE_AGENTS_APP, version: 1, agents, ...extra });

describe("readPairingPayload", () => {
  it("test_valid_batch_returns_agents_and_owner", async () => {
    const batch = await readPairingPayload(
      payload(await Promise.all(Array.from({ length: 10 }, () => entry()))),
    );
    expect(batch.owner).toBe(getPublicKey(ownerKey));
    expect(batch.agents).toHaveLength(10);
  });

  it("test_envelope_over_cap_is_rejected_even_when_inner_fits", async () => {
    const inner = JSON.stringify({
      app: REMOTE_AGENTS_APP,
      pad: '"'.repeat(3000),
    });
    expect(new TextEncoder().encode(inner).length).toBeLessThan(8192);
    await expect(readPairingPayload(wrap(JSON.parse(inner)))).rejects.toThrow(
      "over 8,192 bytes",
    );
  });

  it("test_defective_batch_is_rejected_whole", async () => {
    const good = await entry();
    const cases: string[] = [
      payload([good], { extra: 1 }),
      payload([{ ...good, extra: 1 }]),
      wrap({ app: REMOTE_AGENTS_APP, version: 2, agents: [good] }),
      JSON.stringify({
        type: "payload",
        payload_type: "nostrconnect",
        payload: "{}",
      }),
      payload([]),
      payload([good, good]),
      payload([{ ...good, pubkey: (await entry()).pubkey }]),
      payload([good, await entry("Bo", generateSecretKey())]),
      payload([{ ...good, name: "" }]),
      payload([{ ...good, name: "a\nb" }]),
      payload([{ ...good, tool: "buzz.pi/pi" }]),
      payload([{ ...good, name: "x".repeat(9000) }]),
    ];
    for (const text of cases)
      await expect(readPairingPayload(text)).rejects.toThrow();
  });
});
