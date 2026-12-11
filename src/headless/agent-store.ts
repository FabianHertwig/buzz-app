import {
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { bytesToHex } from "nostr-tools/utils";
import type { PairedAgent, PairedBatch } from "./pairing-payload";

/** One agent's saved grant: who it is and what it runs. Its key sits beside
 * it in `key`, 0600; an agent counts as paired only once its key exists. */
/** What a removed agent's key file holds instead of its key. */
const REMOVED = "removed";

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
    const file = await open(path, "wx").catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "EEXIST")
          throw new Error("Another pair or remove is running on this host");
        throw error;
      },
    );
    await file.writeFile(String(process.pid));
    await file.close();
    return () => rm(path, { force: true });
  }

  /** The agents whose key is saved and that were never removed. */
  async list(): Promise<AgentGrant[]> {
    const names = await readdir(join(this.root, "agents")).catch(() => []);
    const grants: AgentGrant[] = [];
    for (const name of names) {
      const dir = this.dir(name);
      const key = await readFile(join(dir, "key")).catch(() => undefined);
      const grant = await readFile(join(dir, "grant.json"), "utf8").catch(
        () => undefined,
      );
      if (key && grant && key.toString() !== REMOVED)
        grants.push(JSON.parse(grant) as AgentGrant);
    }
    return grants;
  }

  /** The host's owner: the signer of its agents' tags, if it has any. */
  async owner(): Promise<string | undefined> {
    return (await this.list())[0]?.auth[1];
  }

  /** Saves a checked batch, all or nothing: grants first, then keys, so a
   * crash never leaves a key without its grant. On any failure it deletes
   * every file of this batch and rethrows. */
  async save(batch: PairedBatch) {
    const owner = await this.owner();
    if (owner && owner !== batch.owner)
      throw new Error("This host runs another owner's agents");
    const present = new Set((await this.list()).map((grant) => grant.pubkey));
    if (batch.agents.some((agent) => present.has(agent.pubkey)))
      throw new Error("An agent in the batch is already on this host");
    const tmp = join(this.root, ".tmp");
    await mkdir(tmp, { recursive: true });
    try {
      for (const { secret, ...grant } of batch.agents) {
        await mkdir(this.dir(grant.pubkey), { recursive: true, mode: 0o700 });
        await this.place(
          tmp,
          grant.pubkey,
          "grant.json",
          JSON.stringify(grant),
        );
      }
      for (const { pubkey, secret } of batch.agents)
        await this.place(tmp, pubkey, "key", bytesToHex(secret));
    } catch (error) {
      await Promise.all(
        batch.agents.map((agent) =>
          rm(this.dir(agent.pubkey), { recursive: true, force: true }),
        ),
      );
      throw error;
    }
  }

  /** Replaces the key of an agent its relay archived, so `run` never starts
   * it again; only `remove` clears it. */
  async retire(pubkey: string) {
    await this.place(join(this.root, ".tmp"), pubkey, "key", REMOVED);
  }

  /** Deletes an agent's key and grant. */
  async remove(pubkey: string) {
    await rm(this.dir(pubkey), { recursive: true, force: true });
  }

  private async place(tmp: string, pubkey: string, name: string, text: string) {
    const staged = join(tmp, `${pubkey}.${name}`);
    await writeFile(staged, text, { mode: 0o600 });
    await rename(staged, join(this.dir(pubkey), name));
  }
}
