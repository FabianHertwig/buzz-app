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
import { expect, it, vi } from "vitest";
import { AgentStore, RollbackFailed, StoreLocked } from "./agent-store";
import type { PairedBatch } from "./pairing-payload";

/** A rename onto this path fails once, as a full or failing disk would. */
const disk = vi.hoisted(() => ({ failAt: undefined as string | undefined }));
vi.mock("node:fs/promises", async (actual) => {
  const fs = await actual<typeof import("node:fs/promises")>();
  return {
    ...fs,
    rename: async (from: string, to: string) => {
      if (to !== disk.failAt) return fs.rename(from, to);
      disk.failAt = undefined;
      throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
    },
  };
});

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
  await expect(agents.lock()).rejects.toBeInstanceOf(StoreLocked);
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

it("test_entry_in_the_way_refuses_the_batch_before_commit", async () => {
  const root = await temp();
  const agents = new AgentStore(root);
  const kept = batch("a".repeat(64), 1);
  await agents.save(kept);
  const failing = batch("a".repeat(64), 2);
  // A stray file where the second agent goes.
  await writeFile(join(root, "agents", failing.agents[1]?.pubkey ?? ""), "x");
  await expect(agents.save(failing)).rejects.toThrow("already on this host");
  expect((await agents.list()).map((grant) => grant.pubkey)).toEqual([
    kept.agents[0]?.pubkey,
  ]);
  expect(await readdir(join(root, ".staging"))).toEqual([]);
});

it("test_failed_move_after_commit_is_unknown_and_recovered_forward", async () => {
  const root = await temp();
  const agents = new AgentStore(root);
  const paired = batch("a".repeat(64), 2);
  const [first, second] = paired.agents.map(({ pubkey }) => pubkey) as [
    string,
    string,
  ];
  disk.failAt = join(root, "agents", second);
  await expect(agents.save(paired)).rejects.toBeInstanceOf(RollbackFailed);
  // The first agent stays in place: a committed batch is never rolled back.
  expect(await readdir(join(root, "agents"))).toEqual([first]);
  await agents.recover();
  expect((await agents.list()).length).toBe(2);
  expect(await readdir(join(root, ".staging"))).toEqual([]);
});

it("test_lock_that_cannot_be_made_is_not_reported_as_held", async () => {
  const root = await temp();
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "file"), "");
  const error = await new AgentStore(join(root, "file")).lock().catch((e) => e);
  expect(error).toBeInstanceOf(Error);
  expect(error).not.toBeInstanceOf(StoreLocked);
});

it("test_lock_left_by_a_dead_process_is_taken_over", async () => {
  const root = await temp();
  await mkdir(root, { recursive: true });
  await writeFile(join(root, ".lock"), "999999999");
  const release = await new AgentStore(root).lock();
  await release();
});

it("test_lock_naming_this_process_is_taken_over", async () => {
  const root = await temp();
  await mkdir(root, { recursive: true });
  await writeFile(join(root, ".lock"), String(process.pid));
  const release = await new AgentStore(root).lock();
  await release();
});

it("test_lock_held_here_refuses_another_store_on_the_same_root", async () => {
  const root = await temp();
  const release = await new AgentStore(root).lock();
  await expect(new AgentStore(root).lock()).rejects.toBeInstanceOf(StoreLocked);
  await release();
  await (await new AgentStore(root).lock())();
});
