import { schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { randomUUID } from "node:crypto";
import { finalizeEvent, getPublicKey } from "nostr-tools/pure";
import { bytesToHex, hexToBytes } from "nostr-tools/utils";
import type { Signer } from "../features/relay/transport";

/** Whether the relay stores the kind, so it carries the owner's NIP-OA tag.
 * Ephemeral kinds don't, except NIP-42 auth, which admits the agent socket;
 * presence must carry no tags at all. */
const attested = (kind: number) =>
  kind === 22242 || kind < 20000 || kind >= 30000;

/** Signs as an agent with its own key, carrying its owner's NIP-OA tag on
 * stored events, NIP-42 auth and every NIP-98 request, so a headless host
 * reaches its relay as the agent itself. */
export function agentSigner(
  secret: Uint8Array,
  auth: readonly string[],
  fetcher: typeof fetch = fetch,
): Signer {
  const pubkey = getPublicKey(secret);
  const sign = (event: Parameters<Signer["signEvent"]>[0]) =>
    finalizeEvent(
      {
        ...event,
        tags: [
          ...event.tags.filter((tag) => tag[0] !== "auth"),
          ...(attested(event.kind) ? [[...auth]] : []),
        ],
      },
      secret,
    );
  return {
    getPublicKey: async () => pubkey,
    signEvent: async (event) => sign(event),
    request(url, body, signal) {
      const nip98 = sign({
        kind: 27235,
        content: "",
        created_at: Math.floor(Date.now() / 1000),
        tags: [
          ["u", url],
          ["method", "POST"],
          ["payload", bytesToHex(sha256(new TextEncoder().encode(body)))],
          ["nonce", randomUUID()],
        ],
      });
      return fetcher(url, {
        method: "POST",
        headers: {
          authorization: `Nostr ${Buffer.from(JSON.stringify(nip98)).toString("base64")}`,
          "content-type": "application/json",
          "x-auth-tag": JSON.stringify(auth),
        },
        body,
        ...(signal ? { signal } : {}),
      });
    },
    verifySignatures: async (claims) =>
      claims.map(({ id, pubkey, sig }) => {
        try {
          return schnorr.verify(
            hexToBytes(sig),
            hexToBytes(id),
            hexToBytes(pubkey),
          );
        } catch {
          return false;
        }
      }),
  };
}
