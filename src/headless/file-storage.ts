import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** A `Storage` kept in one JSON file, for code that expects the browser's
 * `localStorage`. Every change rewrites the file through a temp file. */
export function fileStorage(path: string): Storage {
  let items: Record<string, string> = {};
  try {
    items = JSON.parse(readFileSync(path, "utf8"));
  } catch {}
  const save = () => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(`${path}.tmp`, JSON.stringify(items));
    renameSync(`${path}.tmp`, path);
  };
  return {
    get length() {
      return Object.keys(items).length;
    },
    key: (index) => Object.keys(items)[index] ?? null,
    getItem: (key) => items[key] ?? null,
    setItem(key, value) {
      items[key] = String(value);
      save();
    },
    removeItem(key) {
      delete items[key];
      save();
    },
    clear() {
      items = {};
      save();
    },
  };
}
