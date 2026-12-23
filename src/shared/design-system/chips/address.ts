/**
 * A chip address: what a reference in a message actually *is*.
 *
 * The whole point is that a reference carries the identity of the thing it
 * points at, never the letters of its name. The existing client stores literal
 * `@Label` text plus a separate `label -> pubkey` map and re-matches by string
 * at send time; that is why two people with the same display name force a
 * 64-character key into the visible text, why a pasted label needs
 * network-fenced verification, and why editing a name silently unbinds a
 * recipient. An address has no second thing to drift out of agreement with.
 *
 * A display name is resolved *from* an address for presentation and is never
 * treated as its meaning. Renames and same-name identities therefore cost
 * nothing.
 */

/**
 * The kinds of thing a chip may refer to.
 *
 * The design draws the first five. Version 1's picker only *offers* the
 * first three — a message or link chip arrives by another route (referencing a
 * message, pasting a URL) rather than by typing a trigger, so those kinds
 * render before they are authorable. A group chip stands for several people
 * at once, such as a saved team of agents; it looks like an agent's.
 */
export const CHIP_KINDS = [
  "person",
  "agent",
  "channel",
  "message",
  "link",
  "group",
] as const;

export type ChipKind = (typeof CHIP_KINDS)[number];

export type ChipAddress = {
  kind: ChipKind;
  /**
   * Pubkey for a person or agent, channel id for a channel, event id for a
   * message, URL for a link, name for a group (a saved team is private to
   * its owner, so it has no id a reader could look up).
   */
  id: string;
};

/** Stable key for maps and React keys. Not a display value. */
export function chipAddressKey(address: ChipAddress): string {
  return `${address.kind}:${address.id}`;
}
