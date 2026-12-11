import { readFileSync, renameSync, writeFileSync } from "node:fs";
import type { AgentStore } from "../features/agents/store";

/** Agent state in one JSON file on the host's volume. The host is its only
 * program, so its copy is the saved state; each write replaces the file. */
export function fileStore(path: string): AgentStore {
  let entries: Record<string, string> = {};
  try {
    entries = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    // A first start: no state yet.
  }
  let revision = 0;
  const save = () => {
    revision++;
    writeFileSync(`${path}.tmp`, JSON.stringify(entries), { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
  };
  return Object.freeze({
    keys: () => Object.keys(entries),
    get: (key: string) => entries[key] ?? null,
    read: async (key: string) => entries[key] ?? null,
    scan: async (prefix: string) =>
      Object.fromEntries(
        Object.entries(entries).filter(([key]) => key.startsWith(prefix)),
      ),
    set: async (key: string, value: string | null) => {
      if (value === null) delete entries[key];
      else entries[key] = value;
      save();
    },
    add: async (key: string, value: string) => {
      const kept = entries[key];
      if (kept !== undefined) return kept;
      entries[key] = value;
      save();
      return value;
    },
    revision: () => revision,
  });
}
