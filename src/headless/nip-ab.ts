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
const COMPLETE_ACK_MS = 5000;
const HEX32 = /^[0-9a-f]{64}$/;
/** The longest NIP-44 v2 content that decrypts to at most the payload's
 * 8,192 bytes: padded to 8,192, plus 99 bytes, in base64. */
export const MAX_CONTENT = 11_012;
/** Stands in for a payload too large to decrypt, which is rejected. */
const TOO_LARGE = Symbol("too large");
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
   * resolves whether it was stored, which `complete` reports, or undefined
   * when that is unknown, so no `complete` is sent. */
  receive(message: string): Promise<boolean | undefined>;
  socket?: (url: string) => WebSocket;
  now?: () => number;
}>;

/** A pairing relay that never opened, so the next one can be tried. */
class Unreachable extends Error {}

/** Runs one pairing as target over the link's relays, trying the next only
 * when one can't be reached. Resolves whether the payload was stored, or
 * undefined when that is unknown;
 * rejects on abort, denial, mismatch or timeout. */
export async function pairAsTarget(
  link: PairingLink,
  target: PairingTarget,
): Promise<boolean | undefined> {
  try {
    for (const [index, relay] of link.relays.entries()) {
      try {
        return await pairOver(relay, link, target);
      } catch (error) {
        if (!(error instanceof Unreachable) || index === link.relays.length - 1)
          throw error;
      }
    }
    throw new Error("The pairing link names no relay");
  } finally {
    link.secret.fill(0);
  }
}

async function pairOver(
  relay: string,
  link: PairingLink,
  target: PairingTarget,
): Promise<boolean | undefined> {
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
  let buffered: string | typeof TOO_LARGE | undefined;
  let received = false;
  let finished = false;
  let offer: string | undefined;
  let opened = false;
  /** While the payload is being stored: nothing but its end stops it. */
  let receiving = false;
  let closed = false;
  /** Resolves when the relay answers `complete`. */
  let acknowledged: ((id: string) => void) | undefined;

  return new Promise<boolean | undefined>((resolve, reject) => {
    const timer = setTimeout(() => fail("timeout"), SESSION_MS);
    const end = (result: () => void) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      own.fill(0);
      key.fill(0);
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
      // The session timer can't cut a save short and leave keys behind.
      clearTimeout(timer);
      receiving = true;
      const stored =
        message !== TOO_LARGE &&
        (await target.receive(message).catch(() => undefined));
      receiving = false;
      if (!closed && stored !== undefined) {
        const id = send({ type: "complete", success: stored });
        // Closed only once the relay has taken it, or after a short wait.
        await new Promise<void>((done) => {
          const wait = setTimeout(done, COMPLETE_ACK_MS);
          acknowledged = (ok) => {
            if (ok !== id) return;
            clearTimeout(wait);
            done();
          };
        });
      }
      end(() => resolve(stored));
    };
    socket.onerror = () => {
      closed = true;
      if (receiving) return;
      const message = `Couldn't reach the pairing relay ${relay}`;
      end(() => reject(opened ? new Error(message) : new Unreachable(message)));
    };
    socket.onclose = () => {
      closed = true;
      if (receiving) return;
      end(() => reject(new Error("The pairing relay closed the connection")));
    };
    socket.onopen = () => {
      opened = true;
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
        if (frame[0] === "OK") acknowledged?.(frame[1]);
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
      // Only a payload can be this large; it is rejected undecrypted.
      if (event.content.length > MAX_CONTENT) {
        if (received) return;
        received = true;
        seen.add(event.id);
        buffered = TOO_LARGE;
        return void deliver();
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
