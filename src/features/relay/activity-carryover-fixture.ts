/** Test support for the carryover and mute follower specs: a loaded store and
 * the conversations they share. */

import {
  CHANNEL,
  conversationRow,
  DM,
  memoryStorage,
  ROOT,
  scriptedRelay,
  threadRow,
  totals,
} from "./activity-relay-fixture";
import { createActivityStore } from "./activity-store";

export const QUIET = "b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e";

export async function loadedStore(rows: unknown[]) {
  const relay = scriptedRelay();
  const storage = memoryStorage();
  relay.read({ rows, totals: totals(), next: null, marker: "1.0" });
  const store = createActivityStore({ host: relay.host, storage });
  await store.sync();
  return { relay, store, storage };
}

export const rows = [
  conversationRow(CHANNEL, { unread: false }),
  conversationRow(DM, { kind: "dm", unread: false }),
  conversationRow(QUIET, { unread: false }),
  threadRow(ROOT, CHANNEL, { unread: false }),
];
export const setState = (channel: string, state: "muted" | "default") => ({
  type: "set_state",
  target: { channel_id: channel },
  state,
});
