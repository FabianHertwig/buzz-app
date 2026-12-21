import { readView, writeView } from "../../shared/view-state";
import type { RelaySession } from "../relay/session";
import { NEW_CHAT_LABEL } from "../relay/channel-labels";
import { currentVisibility, FLAT_CHAT_LABEL } from "./labels";
import type { ChannelSummary } from "../relay/contracts";

export const unverifiedAudience =
  "Can’t verify who can read this message yet. Try sending again when the chat reconnects.";

// What the chat last showed is a baseline for typing through a reconnect.
// Only current metadata can authorize a send for fewer than everyone.
export function draftBaseline(chat: ChannelSummary | undefined) {
  if (!chat || chat.channelType === "dm" || unmarkedChannel(chat)) return;
  if (chat.visibility === "private") return chat.readers ?? chat.members ?? [];
  // Empty means unknown, which needs confirmation before it is sent.
  return chat.visibility === "public" ? ("public" as const) : [];
}

/** NIP-29 lets a relay leave a public channel unmarked, or send no metadata at
 * all. Relays with chat labels mark every channel, so an unmarked chat is
 * still unknown. */
function unmarkedChannel(chat: ChannelSummary) {
  return (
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

/** Who can read the chat now, or undefined while that is unknown. Nothing is
 * wider than an `original` of everyone, so that needs no current metadata. */
export function draftAudience(
  chat: ChannelSummary | undefined,
  original?: readonly string[] | "public",
) {
  if (!chat || chat.channelType === "dm") return;
  const visibility = currentVisibility(chat);
  if (visibility === "public" || unmarkedChannel(chat))
    return "public" as const;
  if (visibility === "private") return chat.readers ?? chat.members;
  return original === "public" ? original : undefined;
}

export function widerAudienceThan(
  session: Pick<RelaySession, "viewer" | "profiles">,
  readers: readonly string[] | "public",
  previous: readonly string[] | "public",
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
