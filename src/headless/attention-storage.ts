import { HEAD_LIMIT } from "../features/agents/attention-relay";
import { configSupport } from "../features/agents/config-channels";
import {
  type AgentStore,
  readRecords,
  writeRecord,
} from "../features/agents/store";

/** Whether the relay's NIP-11 document supports attention on the relay
 * (NIP-AP "Relay support"): config channels, sync v1, `head` reads, and a
 * sync limit that holds a full attention set. */
export function attentionSupported(info: Record<string, unknown>) {
  const artifacts = info.artifacts as
    | { modes?: unknown; sync?: { version?: unknown; max_events?: unknown } }
    | undefined;
  const max = artifacts?.sync?.max_events;
  return (
    configSupport(info).supported &&
    artifacts?.sync?.version === 1 &&
    Array.isArray(artifacts.modes) &&
    artifacts.modes.includes("head") &&
    Number.isSafeInteger(max) &&
    (max as number) >= HEAD_LIMIT
  );
}

/** Stores each hosted agent's attention on the relay, in the attention
 * channel its owner's Buzz app made for it, so its owner can see and edit it
 * there; the rest of each record, such as timer run state, stays here. Only
 * on a relay that supports it, and only an agent with no attention here yet:
 * moving saved attention is its owner's to do (NIP-AP "Moving attention"),
 * so it stays here. One already on the relay stays there rather than run a
 * stale copy; while the relay lacks support, it doesn't run. */
export async function attentionOnRelay(
  storage: AgentStore,
  pubkeys: readonly string[],
  info: Record<string, unknown>,
) {
  if (!attentionSupported(info)) return { supported: false, kept: [] };
  const records = readRecords(storage);
  const kept: string[] = [];
  for (const pubkey of pubkeys) {
    const record = records[pubkey] ?? {
      pubkey,
      attention: {},
      config: undefined,
    };
    const empty =
      !Object.keys(record.attention).length &&
      !Object.keys(record.skipped ?? {}).length;
    if (record.attentionStorage === "relay") continue;
    if (empty)
      await writeRecord(storage, { ...record, attentionStorage: "relay" });
    else kept.push(pubkey);
  }
  return { supported: true, kept };
}
