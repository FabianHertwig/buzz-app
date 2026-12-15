import { parseUrlPluginSource } from "../features/navigation/targets";

export const artifactKey = ({ id, sha256 }: { id: string; sha256: string }) =>
  `${id}:${sha256}`;

type Listing = { name: string; description: string };

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

const text = (value: unknown) =>
  typeof value === "string" ? value.trim() : "";

/** Only display metadata crosses this boundary. The policy owns the install source. */
export function publisherCatalog(json: string | null) {
  const listings = new Map<string, Listing>();
  if (!json) return listings;
  const raw = record(JSON.parse(json));
  if (raw.schemaVersion !== 1 || !Array.isArray(raw.plugins)) return listings;
  for (const value of raw.plugins) {
    const item = record(value);
    const name = text(item.name);
    if (!name) continue;
    const { url, sha256 } = record(item.artifact);
    try {
      const pin = parseUrlPluginSource({ id: item.id, url, sha256 });
      listings.set(artifactKey(pin), {
        name,
        description: text(item.description) || text(item.tagline),
      });
    } catch {
      // A malformed artifact does not invalidate other listings.
    }
  }
  return listings;
}
