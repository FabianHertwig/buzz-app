import { useProfileGeneration } from "../../features/relay/react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useHeaderChannel } from "../../features/relay/listed-channel";
import type { RelaySession } from "../../features/relay/session";
import { useIdentityNames } from "../../features/identity-names/react";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { AvatarStack } from "../../shared/design-system/ui/AvatarStack";
import { UsersIcon, RobotIcon } from "../../shared/design-system/icons";
import { avatarMedia } from "../../shared/avatar-source";
import { formatPublicKey } from "../../shared/identity/public-key";
import { PROFILE_CACHE_BASE } from "../../features/relay/budget";

const noMembers: readonly string[] = [];
const shown = 3;

/** Preview people in channels, everyone in DMs (agents too, since their rows
 * name only people), and participating agents in Solo chats. */
export function ChannelMemberAvatars({
  session,
  channelId,
}: {
  session: RelaySession;
  channelId: string;
}) {
  const profiles = useSyncExternalStore(
    session.profiles.subscribe,
    session.profiles.snapshot,
    session.profiles.snapshot,
  );
  const choices = useSyncExternalStore(
    session.agentChoices.subscribe,
    session.agentChoices.snapshot,
    session.agentChoices.snapshot,
  );
  const resolveName = useIdentityNames(session.names);
  const roster = useHeaderChannel(
    session.channels,
    channelId,
    (channel) => channel?.members,
  );
  const members = roster ?? noMembers;
  // Separate selections of stable primitives avoid a memoized members/solo tuple.
  const solo = useHeaderChannel(
    session.channels,
    channelId,
    (channel) => channel?.channelType === "solo",
  );
  const dm = useHeaderChannel(
    session.channels,
    channelId,
    (channel) => channel?.channelType === "dm",
  );
  // Three avatars need no more than the base cache. An open channel reserves
  // room for its whole roster, but only the mention menu reads all of it.
  const memberKey = useMemo(
    () => roster?.slice(0, PROFILE_CACHE_BASE).join(":"),
    [roster],
  );
  const profileGeneration = useProfileGeneration(session.profiles);
  const lastRequest = useRef<{
    session: RelaySession;
    channelId: string;
    profileGeneration: number;
    memberKey: string | undefined;
  }>(undefined);
  useEffect(() => {
    const previous = lastRequest.current;
    lastRequest.current = { session, channelId, profileGeneration, memberKey };
    if (!memberKey) return;

    const candidates = memberKey.split(":");
    // A roster update reaches every open header. Delay the new candidates so
    // the header doesn't promote the live notice's profile and status batch.
    const sameDirectory =
      previous?.session === session &&
      previous.channelId === channelId &&
      previous.profileGeneration === profileGeneration;
    const previousKey = sameDirectory ? previous.memberKey : undefined;
    const priorCandidates = new Set(previousKey?.split(":"));
    const wanted = candidates.filter((id) => !priorCandidates.has(id));
    if (wanted.length)
      void session.profiles
        .ensure(
          wanted,
          "background",
          previousKey === undefined ? undefined : { live: true },
        )
        .catch(() => {});
  }, [session, channelId, memberKey, profileGeneration]);
  const agents = useMemo(
    () => new Map(choices.identities.map((agent) => [agent.pubkey, agent])),
    [choices],
  );
  // What the preview shows: relay artwork, else a library agent's avatar.
  const picture = useCallback(
    (id: string) => profiles.get(id)?.picture ?? agents.get(id)?.avatar,
    [profiles, agents],
  );
  const isAgent = useCallback(
    (id: string) => agents.has(id) || !!profiles.get(id)?.isAgent,
    [agents, profiles],
  );
  const preview = useMemo(
    () =>
      members
        .filter((id) => dm || (solo ? isAgent(id) : !isAgent(id)))
        // Prefer recognizable photos over key-only placeholders.
        .sort((a, b) => Number(!!picture(b)) - Number(!!picture(a))),
    [members, dm, solo, isAgent, picture],
  );
  // Shown members with a photo keep their slot for this mount, so a profile
  // arriving later fills an unknown slot instead of re-sorting the preview.
  // Only a held member who leaves or no longer qualifies is replaced.
  const pictured = (id: string) => !!picture(id);
  const [held, setHeld] = useState(() =>
    preview.slice(0, shown).filter(pictured),
  );
  const kept = held.filter((id) => preview.includes(id) && pictured(id));
  const ordered = [...kept, ...preview.filter((id) => !kept.includes(id))];
  const front = ordered.slice(0, shown);
  const nextHeld = front.filter(pictured);
  if (nextHeld.join(":") !== held.join(":")) setHeld(nextHeld);
  if (!preview.length) {
    const Icon = solo ? RobotIcon : UsersIcon;
    return (
      <Avatar
        size="small"
        shape="circle"
        alt=""
        fallback={solo ? "Agents" : "Members"}
        fallbackContent={<Icon size="1rem" aria-hidden="true" />}
      />
    );
  }
  return (
    <AvatarStack
      size="small"
      max={shown}
      items={ordered.map((id, index) =>
        // Members past the shown ones only count.
        index < shown
          ? {
              id,
              name: resolveName(
                id,
                profiles.get(id)?.name ??
                  agents.get(id)?.name ??
                  formatPublicKey(id) ??
                  "Member",
              ),
              src: avatarMedia(picture(id), session.media),
              shape: isAgent(id) ? "squircle" : "circle",
            }
          : { id, name: "", shape: isAgent(id) ? "squircle" : "circle" },
      )}
    />
  );
}
