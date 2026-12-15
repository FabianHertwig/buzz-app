import {
  type AgentStore,
  readRecords,
  writeRecord,
} from "../features/agents/store";

/** Stores each hosted agent's attention on the relay, in the attention
 * channel its owner's Buzz app made for it, so its owner can see and edit it
 * there. The rest of each record, such as timer run state, stays here. */
export async function attentionOnRelay(
  storage: AgentStore,
  pubkeys: readonly string[],
) {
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
}
