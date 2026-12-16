import { communityDestination } from "./destination";
import type { Membership } from "./service";

export const COMMUNITY_NAME_MAX_LENGTH = 100;
const prefix = "buzz-community-name.v1:";
const cleanName = (value: unknown) =>
  typeof value === "string" &&
  value.length <= COMMUNITY_NAME_MAX_LENGTH &&
  ![...value].some(
    (character) =>
      character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
  )
    ? value.trim()
    : undefined;

/** NIP-11 names are presentation, never a relay identity or permission. */
export function publishedCommunityName(value: unknown) {
  const name = cleanName(value);
  return name && name !== "Buzz Relay" ? name : undefined;
}

export const communityDefaultName = (
  community: Pick<Membership, "name" | "publishedName">,
) => community.publishedName || community.name;
export const communityName = (
  community: Pick<Membership, "name" | "publishedName" | "localName">,
) => community.localName || communityDefaultName(community);

/** Consequential notices retain the captured name and exact destination. */
export function communityActionLabel(community: Membership) {
  const name = communityDefaultName(community);
  const local =
    community.localName && community.localName !== name
      ? ` (shown as ${community.localName} on this device)`
      : "";
  return `${name}${local} — ${communityDestination(community.id).url}`;
}

export function localCommunityNameKey(id: string, viewer: string) {
  return `${prefix}${JSON.stringify([communityDestination(id).url, viewer])}`;
}
export function readLocalCommunityName(
  id: string,
  viewer: string,
  fallback?: string,
) {
  try {
    return (
      cleanName(localStorage.getItem(localCommunityNameKey(id, viewer))) ||
      undefined
    );
  } catch {
    return fallback;
  }
}
/** Required persistence: a rejected write leaves the current projection untouched. */
export function saveLocalCommunityName(
  id: string,
  viewer: string,
  value: string,
) {
  const name = cleanName(value);
  if (name === undefined)
    throw new Error(
      `Use a name of ${COMMUNITY_NAME_MAX_LENGTH} characters or fewer, without line breaks.`,
    );
  const key = localCommunityNameKey(id, viewer);
  try {
    if (name) localStorage.setItem(key, name);
    else localStorage.removeItem(key);
    if (localStorage.getItem(key) !== (name || null))
      throw new Error("Write was not retained");
  } catch {
    throw new Error(
      "Couldn’t save the display name on this device. Try again.",
    );
  }
  return name || undefined;
}

/** The community's address as a person reads it: host and any port. */
export function communityAddress(id: string) {
  try {
    return new URL(communityDestination(id).url).host;
  } catch {
    return id;
  }
}

/** The first DNS label of an address. An IP address has no such label, so it
 * stays whole; a dotless host such as `localhost` is already its own label. */
function shortAddress(address: string) {
  const host = address.replace(/:\d+$/, "");
  if (host.startsWith("[") || /^\d+(?:\.\d+){3}$/.test(host)) return address;
  return host.split(".")[0] || address;
}

/**
 * Switcher labels, one per membership id. A real name wins: this device's
 * name, then a published or joined name that isn't just the host.
 * Otherwise the row shows the address's first label, lowercase. Rows whose
 * label would match another row's label show their full address instead.
 */
export function communitySwitcherLabels(
  memberships: readonly Pick<
    Membership,
    "id" | "name" | "publishedName" | "localName"
  >[],
): ReadonlyMap<string, string> {
  const rows = memberships.map((membership) => {
    const address = communityAddress(membership.id);
    const short = shortAddress(address).toLowerCase();
    const hosts = [address, address.replace(/:\d+$/, "")];
    // A name that only repeats the host is no name.
    const real = (name: string | undefined) => {
      const trimmed = name?.trim();
      return trimmed && !hosts.includes(trimmed.toLowerCase())
        ? trimmed
        : undefined;
    };
    const named =
      membership.localName ||
      real(membership.publishedName) ||
      real(membership.name);
    return { id: membership.id, address, label: named ?? short };
  });
  // Labels that differ only in case or spacing read as the same name: a row
  // renders runs of whitespace as one space. A clashing row
  // falls back to its address, which can itself clash with another row's
  // name, so this repeats until no label changes; addresses never change, so
  // it ends within one pass per row.
  const key = (label: string) => label.replace(/\s+/g, " ").toLowerCase();
  for (let changed = true; changed; ) {
    changed = false;
    const counts = new Map<string, number>();
    for (const { label } of rows)
      counts.set(key(label), (counts.get(key(label)) ?? 0) + 1);
    for (const row of rows)
      if (row.label !== row.address && (counts.get(key(row.label)) ?? 0) > 1) {
        row.label = row.address;
        changed = true;
      }
  }
  return new Map(rows.map(({ id, label }) => [id, label]));
}
