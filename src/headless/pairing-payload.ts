import { nip19 } from "nostr-tools";
import { getPublicKey } from "nostr-tools/pure";
import { authTagOwner } from "../features/agents/owner-attestation";

/** The NIP-AB `custom` payload that hands agents to a remote host
 * (`docs/nips/NIP-AB.md`, Remote-Agent Payload, in block/buzz). */
export const REMOTE_AGENTS_APP = "xyz.block.buzz.remote-agents";
export const TOOLS = [
  "buzz.goose/goose",
  "buzz.codex/codex",
  "buzz.claude-code/claude-code",
] as const;

export type PairedAgent = Readonly<{
  pubkey: string;
  secret: Uint8Array;
  auth: readonly string[];
  name: string;
  tool: (typeof TOOLS)[number];
}>;
export type PairedBatch = Readonly<{
  owner: string;
  agents: readonly PairedAgent[];
}>;

const KEY = /^[0-9a-f]{64}$/;
const CONTROL = /[\p{Cc}\p{Cf}]/u;
const ENTRY = ["pubkey", "nsec", "auth", "name", "tool"];

/** Checks the whole batch in a decrypted NIP-AB `payload` message, all or
 * nothing; throws on the first defect. Its size was bounded before it was
 * decrypted (`pairAsTarget`). */
export async function readPairingPayload(
  message: string,
  now = Math.floor(Date.now() / 1000),
): Promise<PairedBatch> {
  const outer: unknown = parseUnique(message);
  if (
    !outer ||
    typeof outer !== "object" ||
    !("type" in outer && outer.type === "payload") ||
    !("payload_type" in outer && outer.payload_type === "custom") ||
    !("payload" in outer && typeof outer.payload === "string")
  )
    throw new Error("Not a custom pairing payload");
  const body: unknown = parseUnique(outer.payload);
  if (!exactly(body, ["app", "version", "agents"]))
    throw new Error("The payload has missing or unknown fields");
  if (body.app !== REMOTE_AGENTS_APP)
    throw new Error("Not a remote-agents payload");
  if (body.version !== 1) throw new Error("Unsupported payload version");
  const entries = body.agents;
  if (!Array.isArray(entries) || entries.length < 1 || entries.length > 10)
    throw new Error("A batch has 1 to 10 agents");
  const agents: PairedAgent[] = [];
  let owner: string | undefined;
  for (const entry of entries) {
    if (!exactly(entry, ENTRY))
      throw new Error("An agent has missing or unknown fields");
    const { pubkey, nsec, auth, name, tool } = entry;
    if (typeof pubkey !== "string" || !KEY.test(pubkey))
      throw new Error("An agent's pubkey is not lowercase hex");
    if (agents.some((agent) => agent.pubkey === pubkey))
      throw new Error("An agent appears twice");
    const decoded = typeof nsec === "string" ? decodeNsec(nsec) : undefined;
    if (!decoded || getPublicKey(decoded) !== pubkey)
      throw new Error("An agent's key does not match its pubkey");
    if (!Array.isArray(auth) || !auth.every((part) => typeof part === "string"))
      throw new Error("An agent's auth tag is malformed");
    const signer = await authTagOwner(pubkey, auth);
    if (!signer || (owner && signer !== owner))
      throw new Error("An agent's auth tag is not signed by the batch's owner");
    if (!usableNow(auth[2] ?? "", now))
      throw new Error("An agent's auth tag doesn't let it work now");
    owner = signer;
    const bytes =
      typeof name === "string" ? new TextEncoder().encode(name).length : 0;
    if (
      typeof name !== "string" ||
      bytes < 1 ||
      bytes > 64 ||
      !name.trim() ||
      CONTROL.test(name)
    )
      throw new Error(
        "An agent's name must be 1 to 64 bytes, not only spaces, without control or format characters",
      );
    if (!TOOLS.includes(tool as PairedAgent["tool"]))
      throw new Error("An agent's tool is not one this host runs");
    agents.push({
      pubkey,
      secret: decoded,
      auth,
      name,
      tool: tool as PairedAgent["tool"],
    });
  }
  if (!owner) throw new Error("The batch has no owner");
  return { owner, agents };
}

/** Whether a tag's conditions, valid already, let the agent post any kind
 * now: no `kind=` clause, and a time window that is open. */
function usableNow(conditions: string, now: number) {
  return conditions.split("&").every((clause) => {
    if (clause === "") return true;
    const value = Number(clause.replace(/^\D+/, ""));
    if (clause.startsWith("created_at<")) return now < value;
    if (clause.startsWith("created_at>")) return now > value;
    return false;
  });
}

/** `JSON.parse`, refusing an object that names a key twice, which
 * `JSON.parse` would silently resolve to the last one. */
function parseUnique(text: string): unknown {
  const value: unknown = JSON.parse(text);
  // Valid JSON: every string is a key exactly when a `:` follows it.
  const objects: Set<string>[] = [];
  const string = /"(?:[^"\\]|\\.)*"/y;
  const colon = /\s*:/y;
  for (let at = 0; at < text.length; at++) {
    const char = text[at];
    if (char === "{" || char === "[") objects.push(new Set());
    else if (char === "}" || char === "]") objects.pop();
    else if (char === '"') {
      string.lastIndex = at;
      const raw = string.exec(text)?.[0] ?? "";
      at += raw.length - 1;
      colon.lastIndex = at + 1;
      if (!colon.test(text)) continue;
      const keys = objects.at(-1);
      const key = JSON.parse(raw) as string;
      if (keys?.has(key)) throw new Error("The payload names a field twice");
      keys?.add(key);
    }
  }
  return value;
}

function exactly(
  value: unknown,
  fields: readonly string[],
): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return (
    keys.length === fields.length &&
    fields.every((field) => keys.includes(field))
  );
}

function decodeNsec(nsec: string) {
  try {
    const decoded = nip19.decode(nsec);
    return decoded.type === "nsec" ? decoded.data : undefined;
  } catch {
    return undefined;
  }
}
