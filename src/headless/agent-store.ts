import {
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { bytesToHex } from "nostr-tools/utils";
import type { PairedAgent, PairedBatch } from "./pairing-payload";

/** A batch that is neither fully saved nor fully undone: its outcome is
 * unknown until `recover` or the owner settles it. */
export class RollbackFailed extends Error {}

/** The lock paths this process holds. */
const held = new Set<string>();

/** The host lock is held by a running pair, remove or start. */
export class StoreLocked extends Error {
  constructor() {
    super("Another pair or remove is running on this host");
  }
}

/** Whether a process with this pid is running. */
function alive(pid: number) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** What a removed agent's key file holds instead of its key. */
const REMOVED = "removed";
/** Written in a staged batch once all of it is staged: from then on the
 * batch is finished, never rolled back, after a crash. */
const COMMITTED = "committed";

/** One agent's saved grant: who it is and what it runs. Its key sits beside
 * it in `key`, 0600; an agent counts as paired only once its key exists. */
export type AgentGrant = Readonly<{
  pubkey: string;
  auth: readonly string[];
  name: string;
  tool: PairedAgent["tool"];
}>;

/** The host's agents on its volume: `agents/<pubkey>/{grant.json,key}`.
 * Writes stage in `.tmp` on the same filesystem, so an interrupted write
 * never looks like a key file. */
export class AgentStore {
  constructor(private readonly root: string) {}

  private dir(pubkey: string) {
    return join(this.root, "agents", pubkey);
  }

  /** Takes the host lock `pair` and `remove` share, or throws if another
   * holds it, so a busy host fails fast. Returns its release. */
  async lock(): Promise<() => Promise<void>> {
    await mkdir(this.root, { recursive: true });
    const path = join(this.root, ".lock");
    // This process's own claim, made first, so a lock file naming it that it
    // doesn't hold was left by a `run` that died with the same container PID.
    if (held.has(path)) throw new StoreLocked();
    held.add(path);
    try {
      const file = await open(path, "wx").catch(
        async (error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error;
          // A lock whose process is gone was left by a killed pair or remove.
          const pid = Number(await readFile(path, "utf8").catch(() => ""));
          if (pid !== process.pid && alive(pid)) throw new StoreLocked();
          await rm(path, { force: true });
          return open(path, "wx").catch((again: NodeJS.ErrnoException) => {
            throw again.code === "EEXIST" ? new StoreLocked() : again;
          });
        },
      );
      await file.writeFile(String(process.pid));
      await file.close();
    } catch (error) {
      held.delete(path);
      throw error;
    }
    return async () => {
      await rm(path, { force: true });
      held.delete(path);
    };
  }

  /** Every paired agent, including those removed from the community. */
  async entries(): Promise<(AgentGrant & { removed: boolean })[]> {
    const names = await readdir(join(this.root, "agents")).catch(() => []);
    const entries: (AgentGrant & { removed: boolean })[] = [];
    for (const name of names) {
      const dir = this.dir(name);
      const key = await readFile(join(dir, "key"), "utf8").catch(
        () => undefined,
      );
      const grant = await readFile(join(dir, "grant.json"), "utf8").catch(
        () => undefined,
      );
      if (key && grant)
        entries.push({
          ...(JSON.parse(grant) as AgentGrant),
          removed: key === REMOVED,
        });
    }
    return entries;
  }

  /** The agents `run` starts: paired and never removed. */
  async list(): Promise<AgentGrant[]> {
    return (await this.entries())
      .filter((entry) => !entry.removed)
      .map(({ removed: _, ...grant }) => grant);
  }

  /** The host's owner: the signer of its agents' tags, removed ones too. */
  async owner(): Promise<string | undefined> {
    return (await this.entries())[0]?.auth[1];
  }

  /** Finishes the batch a crash left committed and deletes one it left
   * uncommitted. Call while holding the lock. */
  async recover() {
    const staging = join(this.root, ".staging");
    for (const name of await readdir(staging).catch(() => [])) {
      const stage = join(staging, name);
      const committed = await readFile(join(stage, COMMITTED)).then(
        () => true,
        () => false,
      );
      if (committed)
        for (const pubkey of await readdir(stage))
          if (pubkey !== COMMITTED) await this.move(stage, pubkey);
      await rm(stage, { recursive: true, force: true });
    }
  }

  /** Saves a checked batch, all or nothing, while holding the lock: the whole
   * batch is staged, then marked committed, then moved into place. Writing
   * the marker is one-way: before it a failure deletes the stage and
   * rethrows; after it nothing is rolled back, a failed move throws
   * `RollbackFailed`, and `recover` finishes the batch. */
  async save(batch: PairedBatch) {
    const owner = await this.owner();
    if (owner && owner !== batch.owner)
      throw new Error("This host runs another owner's agents");
    // Any entry, a stray file too, would make a move fail after the marker.
    const present = new Set(
      await readdir(join(this.root, "agents")).catch(() => []),
    );
    if (batch.agents.some((agent) => present.has(agent.pubkey)))
      throw new Error(
        "An agent in the batch is already on this host or was removed from it",
      );
    const stage = join(this.root, ".staging", randomUUID());
    try {
      for (const { secret, ...grant } of batch.agents) {
        const dir = join(stage, grant.pubkey);
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await writeFile(join(dir, "grant.json"), JSON.stringify(grant), {
          mode: 0o600,
        });
        await writeFile(join(dir, "key"), bytesToHex(secret), { mode: 0o600 });
      }
      await writeFile(join(stage, COMMITTED), "");
    } catch (error) {
      await rm(stage, { recursive: true, force: true });
      throw error;
    }
    try {
      for (const { pubkey } of batch.agents) await this.move(stage, pubkey);
    } catch {
      throw new RollbackFailed("A committed batch couldn't be moved in");
    }
    // Every agent is in place; `recover` clears a stage left here.
    await rm(stage, { recursive: true, force: true }).catch(() => {});
  }

  /** Moves a staged agent into place, unless a crash already did. */
  private async move(stage: string, pubkey: string) {
    await mkdir(join(this.root, "agents"), { recursive: true });
    await rename(join(stage, pubkey), this.dir(pubkey)).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      },
    );
  }

  /** Replaces the key of an agent its relay archived, so `run` never starts
   * it again; only `remove` clears it. */
  async retire(pubkey: string) {
    await this.place(join(this.root, ".tmp"), pubkey, "key", REMOVED);
  }

  /** Deletes an agent's key, then the rest of it, so no grant outlives a
   * key it names and no key is left half-deleted. */
  async remove(pubkey: string) {
    await rm(join(this.dir(pubkey), "key"), { force: true });
    await rm(this.dir(pubkey), { recursive: true, force: true });
  }

  private async place(tmp: string, pubkey: string, name: string, text: string) {
    await mkdir(tmp, { recursive: true });
    const staged = join(tmp, `${pubkey}.${name}`);
    await writeFile(staged, text, { mode: 0o600 });
    await rename(staged, join(this.dir(pubkey), name));
  }
}
