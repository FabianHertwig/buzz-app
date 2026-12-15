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
import { attentionOnRelay, attentionSupported } from "./attention-storage";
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
/** A relay's NIP-11 document that supports attention on the relay. */
const supported = (sync: Record<string, unknown> = {}, modes = ["head"]) => ({
  supported_extensions: ["nip-cl", "nip-ar"],
  artifacts: {
    version: 1,
    revision_kind: 45010,
    modes,
    sync: { version: 1, max_events: 500, ...sync },
  },
});
const state = async () =>
  join(await mkdtemp(join(tmpdir(), "host-")), "s.json");

it("test_first_start_stores_each_agent_attention_on_the_relay", async () => {
  const path = await state();
  await attentionOnRelay(fileStore(path), [a, b], supported());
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
  await attentionOnRelay(restarted, [a], supported());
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

it.each([
  ["a sync limit under a full set", supported({ max_events: 499 })],
  ["no head reads", supported({}, ["latest"])],
  [
    "no sync",
    {
      ...supported(),
      artifacts: { version: 1, revision_kind: 45010, modes: ["head"] },
    },
  ],
  ["no config channels", { ...supported(), supported_extensions: ["nip-ar"] }],
])("test_relay_with_%s_does_not_support_attention", (_, info) => {
  expect(attentionSupported(info)).toBe(false);
});

it("test_relay_with_a_full_set_limit_supports_attention", () => {
  expect(attentionSupported(supported())).toBe(true);
});

it("test_unsupported_relay_leaves_local_agents_local_and_relay_agents_on_relay", async () => {
  const path = await state();
  await writeRecord(fileStore(path), {
    pubkey: b,
    config: undefined,
    attention: {},
    attentionStorage: "relay",
  });
  // A restart against a relay that no longer supports it.
  const restarted = fileStore(path);
  expect(
    await attentionOnRelay(restarted, [a, b], supported({ max_events: 499 })),
  ).toEqual({ supported: false, kept: [] });
  const records = readRecords(restarted);
  expect(records[a]).toBeUndefined();
  expect(records[b]?.attentionStorage).toBe("relay");
});

it("test_saved_local_attention_stays_local_on_a_supported_relay", async () => {
  const path = await state();
  const local: AgentRecord = {
    pubkey: a,
    config: undefined,
    attention: {
      "interest/x": {
        slug: "interest/x",
        value: { type: "interest", instructions: "Help" },
        modifiedAt: 100,
      },
      "watch/every": { slug: "watch/every", value: interval, modifiedAt: 100 },
    },
    timers: { "watch/every": { armedAt: 100, nextDue: 7300, used: 2 } },
  };
  await writeRecord(fileStore(path), local);
  const restarted = fileStore(path);
  expect(await attentionOnRelay(restarted, [a, b], supported())).toEqual({
    supported: true,
    kept: [a],
  });
  const records = readRecords(restarted);
  expect(records[a]?.attentionStorage).toBeUndefined();
  expect(records[a]?.timers).toEqual(local.timers);
  expect(Object.keys(records[a]?.attention ?? {})).toHaveLength(2);
  expect(records[b]?.attentionStorage).toBe("relay");
});
