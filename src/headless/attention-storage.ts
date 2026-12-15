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
 * on a relay that supports it: elsewhere agents keep their attention here,
 * and one already on the relay stays there rather than run a stale copy. */
export async function attentionOnRelay(
  storage: AgentStore,
  pubkeys: readonly string[],
  info: Record<string, unknown>,
) {
  if (!attentionSupported(info)) return false;
  const records = readRecords(storage);
  for (const pubkey of pubkeys) {
    const record = records[pubkey] ?? {
      pubkey,
      attention: {},
      config: undefined,
    };
    if (record.attentionStorage !== "relay")
      await writeRecord(storage, { ...record, attentionStorage: "relay" });
  }
  return true;
}
