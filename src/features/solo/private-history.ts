import { readView, writeView } from "../../shared/view-state";
import type { RelaySession } from "../relay/session";
import { NEW_CHAT_LABEL } from "../relay/channel-labels";
import { currentVisibility, FLAT_CHAT_LABEL } from "./labels";
import type { ChannelSummary } from "../relay/contracts";

export type Audience = readonly string[] | "public";

export const unverifiedAudience =
  "Can’t verify who can read this message yet. Try sending again when the chat reconnects.";

// What the chat last showed is a baseline for typing through a reconnect.
// Only current metadata can authorize a send for fewer than everyone.
export function draftBaseline(
  session: LabelSupport,
  chat: ChannelSummary | undefined,
) {
  if (!chat || chat.channelType === "dm") return;
  // Public here too, so text saved without readers still asks before it is sent.
  if (unmarkedChannel(session, chat)) return "public" as const;
  if (chat.visibility === "private") return chat.readers ?? chat.members ?? [];
  // Empty means unknown, which needs confirmation before it is sent.
  return chat.visibility === "public" ? ("public" as const) : [];
}

type LabelSupport = {
  channels: Pick<RelaySession["channels"], "channelIdentity">;
};
type AudienceSupport = {
  channels: Pick<RelaySession["channels"], "channelIdentity" | "membership">;
};

/** NIP-29 lets a relay leave a public channel unmarked, or send no metadata at
 * all. Relays with chat labels mark every channel, so there an unmarked one is
 * still unknown. */
function unmarkedChannel(session: LabelSupport, chat: ChannelSummary) {
  return (
    session.channels.channelIdentity?.() !== true &&
    !chat.visibility &&
    !chat.private &&
    !chat.cached &&
    !chat.metadataCached &&
    !chat.metadataPending &&
    chat.channelType !== "solo" &&
    !chat.labels?.includes(NEW_CHAT_LABEL) &&
    !chat.labels?.includes(FLAT_CHAT_LABEL)
  );
}

export const membershipMoving = (
  session: AudienceSupport,
  chat: ChannelSummary,
) => session.channels.membership?.(chat.id)?.status === "transition";

/** Who can read the chat now, or undefined while that is unknown. Nothing is
 * wider than an `original` of everyone, so that needs no current metadata. */
export function draftAudience(
  session: AudienceSupport,
  chat: ChannelSummary | undefined,
  original?: Audience,
) {
  if (!chat || chat.channelType === "dm") return;
  const visibility = currentVisibility(chat);
  if (visibility === "public" || unmarkedChannel(session, chat))
    return "public" as const;
  // While membership moves to another authority, the roster held is the old one.
  if (visibility === "private" && !membershipMoving(session, chat))
    return chat.readers ?? chat.members;
  return original === "public" ? original : undefined;
}

/** Readers of both parts of a text. A missing snapshot on either part leaves
 * the combined audience unknown. */
export function commonReaders(
  a: Audience | undefined,
  b: Audience | undefined,
) {
  if (!a || !b) return a || b ? [] : undefined;
  if (a === "public") return b;
  if (b === "public") return a;
  const readers = new Set(b);
  return a.filter((key) => readers.has(key));
}

/** The audience of text edited while the chat showed `baseline`. Whoever could
 * read only the earlier text, or only the edit, needs confirmation. A list
 * survives a roster that is still loading. */
export function editedAudience(
  original: Audience | undefined,
  baseline: Audience | undefined,
) {
  if (!original || !baseline) return original;
  if (original !== "public" && !baseline.length) return original;
  return commonReaders(original, baseline);
}

export function widerAudienceThan(
  session: Pick<RelaySession, "viewer" | "profiles">,
  readers: Audience,
  previous: Audience,
) {
  if (previous === "public" || readers === previous) return false;
  if (readers === "public") return true;
  const allowed = new Set(previous);
  return readers.some(
    (key) =>
      !allowed.has(key) &&
      (!session.viewer ||
        (key !== session.viewer &&
          session.profiles.owner?.(key) !== session.viewer)),
  );
}

// Only a hint. The relay also knows about people who joined on other devices.
export function rememberPrivateHistory(scope: string, id: string) {
  writeView(scope, `chat:private-history:${id}`, true);
}

export function privateHistory(
  session: RelaySession,
  channel: ChannelSummary | undefined,
) {
  if (
    channel?.visibility !== "private" ||
    channel.cached ||
    channel.metadataCached
  )
    return false;
  if (readView(session.scope, `chat:private-history:${channel.id}`, false))
    return true;
  const { identities } = session.agentChoices.snapshot();
  return (
    channel.members?.some((key) => {
      if (
        key === session.viewer ||
        identities.some((agent) => agent.pubkey === key)
      )
        return false;
      const owner = session.profiles.owner?.(key);
      if (owner) return owner !== session.viewer;
      const profile = session.profiles.snapshot().get(key);
      return profile && !profile.isAgent && !profile.nameIsFallback;
    }) ?? false
  );
}

export const HISTORY_WARNING =
  "This chat can’t be made public because someone besides you and your agents has been a member. Use Share a copy for one message.";
