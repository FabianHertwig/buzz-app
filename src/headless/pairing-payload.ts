import { nip19 } from "nostr-tools";
import { getPublicKey } from "nostr-tools/pure";
import { authTagOwner } from "../features/agents/owner-attestation";

/** The NIP-AB `custom` payload that hands agents to a remote host
 * (`docs/nips/NIP-AB.md`, Remote-Agent Payload, in block/buzz). */
export const REMOTE_AGENTS_APP = "xyz.block.buzz.remote-agents";
export const MAX_PAYLOAD_BYTES = 8192;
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
const CONTROL = /\p{Cc}/u;
const ENTRY = ["pubkey", "nsec", "auth", "name", "tool"];

/** Checks the whole batch in a decrypted NIP-AB `payload` message, all or
 * nothing; throws on the first defect. The size cap covers the whole message,
 * envelope and escaping included, so its frame fits the pairing relay. */
export async function readPairingPayload(
  message: string,
): Promise<PairedBatch> {
  if (new TextEncoder().encode(message).length > MAX_PAYLOAD_BYTES)
    throw new Error("The payload is over 8,192 bytes");
  const outer: unknown = JSON.parse(message);
  if (
    !outer ||
    typeof outer !== "object" ||
    !("type" in outer && outer.type === "payload") ||
    !("payload_type" in outer && outer.payload_type === "custom") ||
    !("payload" in outer && typeof outer.payload === "string")
  )
    throw new Error("Not a custom pairing payload");
  const body: unknown = JSON.parse(outer.payload);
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
    owner = signer;
    const bytes =
      typeof name === "string" ? new TextEncoder().encode(name).length : 0;
    if (
      typeof name !== "string" ||
      bytes < 1 ||
      bytes > 64 ||
      CONTROL.test(name)
    )
      throw new Error(
        "An agent's name must be 1 to 64 bytes, without control characters",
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
