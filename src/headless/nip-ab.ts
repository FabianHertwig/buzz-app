import { secp256k1 } from "@noble/curves/secp256k1.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { timingSafeEqual } from "node:crypto";
import * as nip44 from "nostr-tools/nip44";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  verifyEvent,
  type Event,
} from "nostr-tools/pure";
import { bytesToHex, hexToBytes } from "nostr-tools/utils";

// NIP-AB device pairing, target role only: the side that receives a payload
// (`docs/nips/NIP-AB.md` in block/buzz). The source is the owner's app.

const KIND = 24134;
const SESSION_MS = 120_000;
const HEX32 = /^[0-9a-f]{64}$/;
const text = (value: string) => new TextEncoder().encode(value);
const hkdf32 = (ikm: Uint8Array, salt: Uint8Array, info: string) =>
  hkdf(sha256, ikm, salt, text(info), 32);

export const deriveSessionId = (secret: Uint8Array) =>
  hkdf32(secret, new Uint8Array(), "nostr-pair-session-id");

/** The unhashed x-coordinate of the shared point, with `pubkey` lifted to
 * even parity. */
export const ecdhShared = (secret: Uint8Array, pubkey: Uint8Array) =>
  secp256k1.getSharedSecret(secret, Uint8Array.of(2, ...pubkey)).slice(1, 33);

export function deriveSas(shared: Uint8Array, secret: Uint8Array) {
  const input = hkdf32(shared, secret, "nostr-pair-sas-v1");
  const code = new DataView(input.buffer, input.byteOffset).getUint32(0) % 1e6;
  return { input, code: String(code).padStart(6, "0") };
}

export const deriveTranscriptHash = (
  sessionId: Uint8Array,
  source: Uint8Array,
  target: Uint8Array,
  sasInput: Uint8Array,
  secret: Uint8Array,
) =>
  hkdf32(
    Uint8Array.from([...sessionId, ...source, ...target, ...sasInput]),
    secret,
    "nostr-pair-transcript-v1",
  );

export type PairingLink = Readonly<{
  source: string;
  secret: Uint8Array;
  relays: readonly string[];
}>;

/** Parses and checks a `nostrpair://` link, or throws. */
export function parsePairingLink(link: string): PairingLink {
  if (link.length > 2048) throw new Error("The pairing link is too long");
  const match = /^nostrpair:\/\/([0-9a-f]{64})\?(.*)$/.exec(link);
  if (!match?.[1]) throw new Error("Not a pairing link");
  const params = new URLSearchParams(match[2]);
  const secret = params.get("secret") ?? "";
  const relays = params.getAll("relay");
  if (!HEX32.test(secret)) throw new Error("The pairing link has no secret");
  if (!relays.length || !relays.every((relay) => /^wss?:\/\/./.test(relay)))
    throw new Error("The pairing link names no pairing relay");
  if ((params.get("v") ?? "1") !== "1")
    throw new Error("This pairing version isn't supported");
  return { source: match[1], secret: hexToBytes(secret), relays };
}

export type PairingTarget = Readonly<{
  /** Shows the 6-digit code; resolves true once the user confirms it here. */
  confirm(code: string): Promise<boolean>;
  /** Handles the decrypted `payload` message after both users confirmed;
   * resolves whether it was stored, which `complete` reports. */
  receive(message: string): Promise<boolean>;
  socket?: (url: string) => WebSocket;
  now?: () => number;
}>;

/** Runs one pairing as target over the link's first relay. Resolves whether
 * the payload was stored; rejects on abort, denial, mismatch or timeout. */
export async function pairAsTarget(
  link: PairingLink,
  target: PairingTarget,
): Promise<boolean> {
  const now = target.now ?? (() => Math.floor(Date.now() / 1000));
  const own = generateSecretKey();
  const ownPub = getPublicKey(own);
  const key = nip44.v2.utils.getConversationKey(own, link.source);
  const sessionId = deriveSessionId(link.secret);
  const sas = deriveSas(ecdhShared(own, hexToBytes(link.source)), link.secret);
  const expected = deriveTranscriptHash(
    sessionId,
    hexToBytes(link.source),
    hexToBytes(ownPub),
    sas.input,
    link.secret,
  );
  const relay = link.relays[0] ?? "";
  const socket = (target.socket ?? ((url) => new WebSocket(url)))(relay);
  const send = (message: object) => {
    const event = finalizeEvent(
      {
        kind: KIND,
        created_at: now(),
        tags: [["p", link.source]],
        content: nip44.v2.encrypt(JSON.stringify(message), key),
      },
      own,
    );
    socket.send(JSON.stringify(["EVENT", event]));
    return event.id;
  };
  const offerMessage = {
    type: "offer",
    version: 1,
    session_id: bytesToHex(sessionId),
  };
  const seen = new Set<string>();
  let verified = false;
  let confirmed = false;
  let buffered: string | undefined;
  let received = false;
  let finished = false;
  let offer: string | undefined;

  return new Promise<boolean>((resolve, reject) => {
    const timer = setTimeout(() => fail("timeout"), SESSION_MS);
    const end = (result: () => void) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      own.fill(0);
      socket.close();
      result();
    };
    const fail = (reason: string) => {
      if (socket.readyState === WebSocket.OPEN) send({ type: "abort", reason });
      end(() => reject(new Error(`Pairing stopped: ${reason}`)));
    };
    const deliver = async () => {
      if (!verified || !confirmed || buffered === undefined) return;
      const message = buffered;
      buffered = undefined;
      const stored = await target.receive(message).catch(() => false);
      send({ type: "complete", success: stored });
      end(() => resolve(stored));
    };
    socket.onerror = () =>
      end(() => reject(new Error(`Couldn't reach the pairing relay ${relay}`)));
    socket.onclose = () =>
      end(() => reject(new Error("The pairing relay closed the connection")));
    socket.onopen = () => {
      socket.send(
        JSON.stringify(["REQ", "pair", { kinds: [KIND], "#p": [ownPub] }]),
      );
      offer = send(offerMessage);
      target.confirm(sas.code).then(
        (yes) => {
          if (!yes) return fail("user_denied");
          confirmed = true;
          void deliver();
        },
        () => fail("user_denied"),
      );
    };
    socket.onmessage = ({ data }) => {
      let event: Event;
      try {
        const frame = JSON.parse(String(data));
        // The app may not be listening yet: offer again until it hears.
        if (frame[0] === "OK" && frame[1] === offer && frame[2] === false)
          return void setTimeout(() => {
            if (!finished) offer = send(offerMessage);
          }, 1000);
        if (frame[0] !== "EVENT") return;
        event = frame[2];
        if (
          event.kind !== KIND ||
          event.pubkey !== link.source ||
          seen.has(event.id) ||
          !event.tags.some((tag) => tag[0] === "p" && tag[1] === ownPub) ||
          !verifyEvent(event)
        )
          return;
      } catch {
        return;
      }
      let message: { type?: unknown; transcript_hash?: unknown };
      let plain: string;
      try {
        plain = nip44.v2.decrypt(event.content, key);
        message = JSON.parse(plain);
      } catch {
        return;
      }
      if (message.type === "abort")
        return end(() => reject(new Error("The app stopped the pairing")));
      if (!verified && message.type === "sas-confirm") {
        seen.add(event.id);
        const hash =
          typeof message.transcript_hash === "string" &&
          HEX32.test(message.transcript_hash)
            ? hexToBytes(message.transcript_hash)
            : new Uint8Array(32);
        if (!timingSafeEqual(hash, expected)) {
          buffered = undefined;
          return fail("sas_mismatch");
        }
        verified = true;
        return void deliver();
      }
      if (message.type === "payload" && !received) {
        received = true;
        buffered = plain;
        return void deliver();
      }
    };
  });
}
