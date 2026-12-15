import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { expect, it } from "vitest";
import { AgentStore } from "./agent-store";
import type { PairedBatch } from "./pairing-payload";

const batch = (owner: string, count = 2): PairedBatch => ({
  owner,
  agents: Array.from({ length: count }, (_, index) => {
    const secret = generateSecretKey();
    const pubkey = getPublicKey(secret);
    return {
      pubkey,
      secret,
      auth: ["auth", owner, "", "sig"],
      name: `Agent ${index}`,
      tool: "buzz.goose/goose",
    };
  }),
});
const temp = () => mkdtemp(join(tmpdir(), "agent-store-"));
const store = async () => new AgentStore(await temp());

it("test_saved_batch_lists_with_private_keys", async () => {
  const root = await temp();
  const agents = new AgentStore(root);
  const saved = batch("a".repeat(64));
  await agents.save(saved);
  expect((await agents.list()).map((grant) => grant.pubkey).sort()).toEqual(
    saved.agents.map((agent) => agent.pubkey).sort(),
  );
  const pubkey = saved.agents[0]?.pubkey ?? "";
  const mode = (await stat(join(root, "agents", pubkey, "key"))).mode;
  expect(mode & 0o077).toBe(0);
});

it("test_another_owners_batch_is_refused_and_nothing_written", async () => {
  const agents = await store();
  await agents.save(batch("a".repeat(64)));
  await expect(agents.save(batch("b".repeat(64), 3))).rejects.toThrow(
    "another owner",
  );
  expect(await agents.list()).toHaveLength(2);
});

it("test_second_lock_fails_until_released", async () => {
  const agents = await store();
  const release = await agents.lock();
  await expect(agents.lock()).rejects.toThrow("Another pair or remove");
  await release();
  await (await agents.lock())();
});

it("test_retired_agent_is_never_listed_again", async () => {
  const root = await temp();
  const agents = new AgentStore(root);
  const saved = batch("a".repeat(64));
  await agents.save(saved);
  const [gone, kept] = saved.agents.map((agent) => agent.pubkey);
  await agents.retire(gone ?? "");
  expect((await agents.list()).map((grant) => grant.pubkey)).toEqual([kept]);
  expect(await readFile(join(root, "agents", gone ?? "", "key"), "utf8")).toBe(
    "removed",
  );
});

it("test_interrupted_batch_is_finished_only_once_committed", async () => {
  const root = await temp();
  const agents = new AgentStore(root);
  const [committed, uncommitted] = [
    batch("a".repeat(64)),
    batch("a".repeat(64)),
  ];
  // As a crash leaves them: one staged and marked, one staged only.
  for (const [name, staged, marked] of [
    ["one", committed, true],
    ["two", uncommitted, false],
  ] as const) {
    const stage = join(root, ".staging", name);
    for (const { secret, ...grant } of staged.agents) {
      await mkdir(join(stage, grant.pubkey), { recursive: true });
      await writeFile(
        join(stage, grant.pubkey, "grant.json"),
        JSON.stringify(grant),
      );
      await writeFile(join(stage, grant.pubkey, "key"), "k");
    }
    if (marked) await writeFile(join(stage, "committed"), "");
  }
  // One agent of the committed batch was already moved into place.
  const [first] = committed.agents;
  await mkdir(join(root, "agents"), { recursive: true });
  await rename(
    join(root, ".staging", "one", first?.pubkey ?? ""),
    join(root, "agents", first?.pubkey ?? ""),
  );
  await agents.recover();
  expect((await agents.list()).map((grant) => grant.pubkey).sort()).toEqual(
    committed.agents.map((agent) => agent.pubkey).sort(),
  );
  expect(await readdir(join(root, ".staging"))).toEqual([]);
});

it("test_failed_commit_deletes_only_its_own_entries", async () => {
  const root = await temp();
  const agents = new AgentStore(root);
  const kept = batch("a".repeat(64), 1);
  await agents.save(kept);
  const failing = batch("a".repeat(64), 2);
  // The second agent's place is taken by a file, so its move fails.
  await writeFile(join(root, "agents", failing.agents[1]?.pubkey ?? ""), "x");
  await expect(agents.save(failing)).rejects.toThrow();
  expect((await agents.list()).map((grant) => grant.pubkey)).toEqual([
    kept.agents[0]?.pubkey,
  ]);
  expect(await readdir(join(root, ".staging"))).toEqual([]);
});
