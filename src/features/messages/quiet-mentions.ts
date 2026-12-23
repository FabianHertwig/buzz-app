import type { MentionRecipient } from "./mention-draft";

/** The most people one message can name without notifying them. */
export const MAX_QUIET = 32;

/** Why a draft can't name another person without notifying them. */
export const QUIET_LIMIT = `You can name up to ${MAX_QUIET} people without notifying them.`;

/** How many people a draft names without notifying them. */
export const quietPeople = (quiet: readonly MentionRecipient[] = []) =>
  new Set(quiet.map((person) => person.pubkey)).size;

const names = (people: readonly MentionRecipient[]) => {
  const unique = [...new Set(people.map((person) => person.name))];
  return unique.length > 1
    ? `${unique.slice(0, -1).join(", ")} and ${unique.at(-1)}`
    : (unique[0] ?? "");
};

/**
 * Why a send can't name `quiet` people without notifying them, or undefined.
 * `partner` is the other member of a one-to-one DM, whom every message there
 * notifies; `toolbar` are the agents a Solo chat's toolbar sends this message
 * to, whom no tag can quiet.
 */
export function quietRefusal(
  quiet: readonly MentionRecipient[],
  {
    partner,
    toolbar = [],
  }: { partner?: string | undefined; toolbar?: readonly string[] },
): string | undefined {
  if (!quiet.length) return undefined;
  const addressed = quiet.filter((person) => person.pubkey === partner);
  if (addressed.length)
    return `${names(addressed)} already gets every message in this DM, so you can't name them without notifying them.`;
  const picked = quiet.filter((person) => toolbar.includes(person.pubkey));
  if (picked.length)
    return new Set(picked.map((person) => person.pubkey)).size > 1
      ? `${names(picked)} are already agents you're sending to, so you can't name them without notifying them. Remove them with Change agents first.`
      : `${names(picked)} is already one of the agents you're sending to, so you can't name them without notifying them. Remove them with Change agents first.`;
  if (quietPeople(quiet) > MAX_QUIET) return QUIET_LIMIT;
  return undefined;
}
