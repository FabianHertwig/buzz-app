import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { AttentionValue } from "../features/agents/attention";
import {
  type AgentRecord,
  readRecords,
  writeRecord,
} from "../features/agents/store";
import { attentionOnRelay } from "./attention-storage";
import { fileStore } from "./file-store";

const a = "a".repeat(64);
const b = "b".repeat(64);
const interval: AttentionValue = {
  type: "timer",
  interest_id: "x",
  prompt: "tick",
  enabled: true,
  interval_secs: 3600,
  armed_at: 100,
  max_occurrences: 3,
  expires_at: null,
};
const calendar = {
  ...interval,
  interval_secs: undefined,
  schedule: { time: "09:00", time_zone: "America/New_York" },
} as AttentionValue;
const state = async () =>
  join(await mkdtemp(join(tmpdir(), "host-")), "s.json");

it("test_first_start_stores_each_agent_attention_on_the_relay", async () => {
  const path = await state();
  await attentionOnRelay(fileStore(path), [a, b]);
  const records = readRecords(fileStore(path));
  expect(records[a]?.attentionStorage).toBe("relay");
  expect(records[b]?.attentionStorage).toBe("relay");
});

it("test_restart_keeps_interval_and_calendar_timer_progress", async () => {
  const path = await state();
  const record: AgentRecord = {
    pubkey: a,
    config: undefined,
    attentionStorage: "relay",
    attention: {
      "interest/x": {
        slug: "interest/x",
        value: { type: "interest", instructions: "Help" },
        modifiedAt: 100,
      },
      "watch/every": { slug: "watch/every", value: interval, modifiedAt: 100 },
      "watch/cal": { slug: "watch/cal", value: calendar, modifiedAt: 100 },
    },
    timers: {
      "watch/every": { armedAt: 100, nextDue: 7300, used: 2 },
      "watch/cal": { armedAt: 100, nextDue: 90000, used: 1 },
    },
  };
  await writeRecord(fileStore(path), record);
  // The host restarts: a new store over the same file.
  const restarted = fileStore(path);
  await attentionOnRelay(restarted, [a]);
  const read = readRecords(restarted)[a];
  expect(read?.timers).toEqual(record.timers);
  expect(Object.keys(read?.attention ?? {}).sort()).toEqual([
    "interest/x",
    "watch/cal",
    "watch/every",
  ]);
  expect(read?.attention["watch/cal"]?.value).toEqual(
    JSON.parse(JSON.stringify(calendar)),
  );
});
