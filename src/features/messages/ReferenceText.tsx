import { isStableArray, publishStable } from "../../shared/freeze-array.ts";
import { channelAt } from "../relay/list-index";
import { checkedHandle } from "./profile-mentions";
import { useChannelIdentityNames } from "../identity-names/react";
import {
  Fragment,
  useMemo,
  useSyncExternalStore,
  type ComponentPropsWithRef,
  type ReactNode,
} from "react";
import { AtIcon, RobotIcon } from "../../shared/design-system/icons/index";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { avatarMedia } from "../../shared/avatar-source";
import type { RelaySession } from "../relay/session";
import type { ComposerSession } from "./composer-session";
import type { ChannelList, ChannelSummary, Profile } from "../relay/contracts";
import { mentionedChannels, messageReferences } from "./message-references";
import { MessageLink } from "../conversation/MessageLink";
import type { ConversationExtensions } from "../conversation/contracts";
import { parseBuzzLink } from "../navigation/buzz-links";
import type { AgentLibrary } from "../agents/library";
import { profileKey } from "../profiles/target";
import styles from "../../shared/InlineReference.module.css";

const emptyProfiles: ReadonlyMap<string, Profile> = new Map();
/** Each directory snapshot's verified usernames, with how many people hold
 * each, built once per snapshot rather than once per chip. */
const handleHolders = new WeakMap<
  ReadonlyMap<string, Profile>,
  ReadonlyMap<string, number>
>();
export function holdersOf(profiles: ReadonlyMap<string, Profile>) {
  let holders = handleHolders.get(profiles);
  if (!holders) {
    const counts = new Map<string, number>();
    for (const profile of profiles.values()) {
      const username = profile.verified?.username;
      if (username) counts.set(username, (counts.get(username) ?? 0) + 1);
    }
    handleHolders.set(profiles, counts);
    holders = counts;
  }
  return holders;
}
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** A mention chip's contents. The icon stays with the first character, so a
 * chip at a line end never strands its icon; the rest wraps within the message.
 * With a picture, the identity's avatar takes the icon's place. */
export function MentionLabel({
  agent,
  label,
  avatar,
}: {
  agent: boolean;
  label: string;
  avatar?: string | undefined;
}) {
  const Icon = agent ? RobotIcon : AtIcon;
  const lead = graphemes.segment(label).containing(0)?.segment ?? "";
  return (
    <>
      <span className={styles.lead}>
        <span role="img" aria-label={agent ? "agent @" : "@"}>
          {avatar ? (
            <span className="inline-chip-avatar">
              <Avatar
                src={avatar}
                alt=""
                fallback={label}
                fallbackContent={<Icon aria-hidden="true" />}
                size="fill"
                shape={agent ? "squircle" : "circle"}
              />
            </span>
          ) : (
            <Icon aria-hidden="true" className={styles.icon} />
          )}
        </span>
        {lead}
      </span>
      {label.slice(lead.length)}
    </>
  );
}

/** A bound profile mention's chip, as messages and their previews show it:
 * its name resolved for the channel, without a namesake qualifier, and
 * marked as an agent or the viewer. A button when it opens the profile. */
export function ProfileMention({
  text,
  target,
  profiles,
  agents,
  viewer,
  resolveName,
  onOpen,
  signed = false,
  reference = false,
  groupReach = false,
  handles,
  hideAvatar,
  media,
}: {
  text: string;
  target: string;
  /** Bound from signed prose, not an explicit profile link. */
  signed?: boolean;
  /** Named by a reference tag only: the message didn't notify them. */
  reference?: boolean;
  /** The message also mentions a group, which may have notified them. */
  groupReach?: boolean;
  /** Verified handles a frozen copy carries, ahead of live profiles. */
  handles?: ReadonlyMap<string, string> | undefined;
  profiles: ReadonlyMap<string, Profile>;
  agents: AgentLibrary["identities"];
  viewer: string | undefined;
  resolveName: (pubkey: string, fallback: string) => string;
  onOpen?: ((target: string) => unknown) | undefined;
  /** Suppress even inline pictures in text-only previews. */
  hideAvatar?: boolean;
  /** Resolves remote avatars. Inline pictures need no media lookup. */
  media?: ((url: string, size: "small") => string | undefined) | undefined;
}) {
  const key = profileKey(target);
  const agent =
    !!key &&
    (agents.some((entry) => entry.pubkey === key) ||
      !!profiles.get(key)?.isAgent);
  // A namesake-qualified span shows its name; its target is the key. Signed
  // prose naming a handle this device verified for the key reads as written,
  // unless someone else known holds that handle too: then the resolved name
  // tells them apart. A handle only a forward claims is the forwarder's
  // word, so it never labels the key; the key's own name does.
  const shown = text.slice(1).replace(/ \([a-f0-9]{64}\)$/i, "");
  const handle = shown.toLowerCase();
  const verified = !!key && checkedHandle(profiles.get(key)) === handle;
  const asWritten =
    signed &&
    verified &&
    shown === text.slice(1) &&
    // The holder counts once; anyone else known with the handle shares it.
    (holdersOf(profiles).get(handle) ?? 0) <= 1;
  const claimed = !!key && !verified && handles?.get(key) === handle;
  // A username only cached here may be stale, so it isn't the fallback name.
  const unchecked =
    !!key && !verified && profiles.get(key)?.verified?.username === handle;
  const label = !key
    ? shown
    : asWritten
      ? shown
      : resolveName(
          key,
          claimed
            ? key.slice(0, 10)
            : unchecked
              ? (profiles.get(key)?.name ?? shown)
              : shown,
        );
  const avatar =
    key && !hideAvatar
      ? avatarMedia(profiles.get(key)?.picture, media)
      : undefined;
  const Mention = onOpen ? "button" : "span";
  // Selection copy reads the identity and the whole label (selection-copy.ts).
  return (
    <Mention
      type={onOpen ? "button" : undefined}
      className={styles.link}
      data-mention-kind={
        target.startsWith("buzz:group:") ? "group" : agent ? "agent" : "person"
      }
      // A name that wasn't notified reads as not notified, you included.
      data-mention-self={key && key === viewer && !reference ? "" : undefined}
      data-mention-reference={reference ? "" : undefined}
      title={
        reference
          ? groupReach
            ? `${label} may have been notified through a group`
            : `${label} wasn't notified`
          : undefined
      }
      data-profile-target={target}
      data-mention-name={label}
      data-mention-avatar={avatar ? "" : undefined}
      aria-label={onOpen ? `View ${label} profile` : undefined}
      onClick={
        onOpen
          ? (event) => {
              event.currentTarget.focus();
              onOpen(target);
            }
          : undefined
      }
    >
      <MentionLabel agent={agent} label={label} avatar={avatar} />
    </Mention>
  );
}
/** A tagged team's chip, as messages show it: the team's name as sent, with
 * an agent mention's look. It stands for its members' names in the text;
 * `copied` is what a copy of it keeps of them, and `unnotified` the ones a
 * copy must not notify either. A button with no action of its own, so a peek
 * can take it as its trigger: extra props and `ref` go to the button. Inert
 * previews draw a span. A `reference` is a team whose message notified none of its members. */
export function TeamMentionChip({
  name,
  copied,
  unnotified,
  reference = false,
  interactive = true,
  ...rest
}: {
  name: string;
  copied: string;
  unnotified: readonly string[];
  reference?: boolean;
  interactive?: boolean;
} & Omit<ComponentPropsWithRef<"button">, "children">) {
  const chip = {
    className: styles.link,
    "data-mention-kind": "agent",
    "data-buzz-team": copied,
    "data-team-unnotified": unnotified.join(" ") || undefined,
    "data-mention-reference": reference ? "" : undefined,
    title: reference ? `${name} wasn't notified` : undefined,
    // Selection copy reads the label as the text it shows.
    "data-mention-name": name,
  };
  const label = <MentionLabel agent label={name} />;
  return interactive ? (
    <button type="button" aria-label={`Team ${name}`} {...rest} {...chip}>
      {label}
    </button>
  ) : (
    <span {...chip}>{label}</span>
  );
}
/** The only channel fields a reference may read; the rest can be out of date. */
export type ReferenceChannel = Pick<
  ChannelSummary,
  "id" | "name" | "channelType" | "private" | "archived"
>;
const emptyChannels: readonly ReferenceChannel[] = Object.freeze([]);
const emptyAgents: AgentLibrary["identities"] = [];
export const emptyReferenceDirectory = {
  profiles: emptyProfiles,
  /** The joined list. Raw `buzz://channel/<id>` links resolve through it
   * alone, so an unjoined channel takes its exact reference's name. */
  channels: emptyChannels,
  /** Channels `#name` prose may link: the joined list, then the open channels
   * a completed public directory read named. */
  named: emptyChannels,
  agents: emptyAgents,
};
const noop = () => () => {};
const profilesSnapshot = () => emptyProfiles;
const channelsSnapshot = () => emptyChannels;
const agentsSnapshot = () => emptyAgents;
type ChannelLists = Pick<RelaySession["channels"], "list" | "openDirectory">;
const referenced = new WeakMap<
  ChannelLists,
  {
    list: ChannelList;
    open: readonly ReferenceChannel[];
    channels: readonly ReferenceChannel[];
    named: readonly ReferenceChannel[];
  }
>();
const sameReference = (a: ReferenceChannel, b: ReferenceChannel | undefined) =>
  a.id === b?.id &&
  a.name === b.name &&
  a.channelType === b.channelType &&
  a.private === b.private &&
  a.archived === b.archived;
const retained = (
  next: readonly ReferenceChannel[],
  prior: readonly ReferenceChannel[] | undefined,
) =>
  prior?.length === next.length &&
  next.every((channel, index) => sameReference(channel, prior[index]))
    ? prior
    : next;
/** Previews and activity replace the list and its summaries on every message.
 * Retain the prior channels while every field a reference reads is unchanged,
 * so mounted rows render only when a label could change.
 *
 * Open channels a completed directory read named follow the joined list in
 * `named`, so `#name` prose links a channel the viewer has not joined once
 * the directory is warm, without reading it to render. The joined list owns a
 * name both carry: the roster's channel links, the directory's duplicate does
 * not. Id links never see the directory (`channels`): its name can be older
 * than the exact reference a mounted link resolves. */
function referenceChannels(queries: ChannelLists) {
  const list = queries.list();
  const open = queries.openDirectory?.() ?? emptyChannels;
  const prior = referenced.get(queries);
  if (prior?.list === list && prior.open === open) return prior;
  const channels = retained(list.channels, prior?.channels);
  const joined = new Set(channels.map((channel) => channel.id));
  const taken = new Set(
    channels
      .filter((channel) => !channel.archived)
      .map((channel) => channel.name),
  );
  const combined = open.length
    ? retained(
        [
          ...channels,
          ...open.filter(
            (channel) => !joined.has(channel.id) && !taken.has(channel.name),
          ),
        ],
        prior?.named,
      )
    : channels;
  const named =
    combined === prior?.named
      ? combined
      : isStableArray(combined)
        ? combined
        : publishStable(combined);
  const entry = { list, open, channels, named };
  referenced.set(queries, entry);
  return entry;
}

const identitiesOf = new WeakMap<
  object,
  { source: AgentLibrary["identities"]; stable: AgentLibrary["identities"] }
>();
const sameIdentity = (
  a: AgentLibrary["identities"][number],
  b: AgentLibrary["identities"][number] | undefined,
) =>
  a.pubkey === b?.pubkey &&
  a.name === b.name &&
  a.avatar === b.avatar &&
  a.definitionId === b.definitionId;
/** Every inventory read replaces the identity list, and a read's own progress
 * replaces the snapshot around it. Keep the prior list while every identity a
 * reference reads is unchanged, so mounted rows render only for a real change. */
function agentIdentities(library: NonNullable<RelaySession["agentLibrary"]>) {
  const source = library.snapshot().identities;
  const prior = identitiesOf.get(library);
  if (prior?.source === source) return prior.stable;
  const stable =
    prior &&
    prior.stable.length === source.length &&
    source.every((identity, index) =>
      sameIdentity(identity, prior.stable[index]),
    )
      ? prior.stable
      : source;
  identitiesOf.set(library, { source, stable });
  return stable;
}

/** Whether markdown entities or backslash escapes could spell a `#name` or URL
 * differently after parsing; callers keep the original shared directory then. */
const hasMarkdownEscapes = (texts: readonly string[]) =>
  texts.some((text) => /[\\&]/.test(text));

/** Whether any text can carry a Buzz or community `/open/` destination (including
 * scheme-less bare hosts like `example.com/open/...`). External-only URLs like
 * `https://example.org/docs` skip joined-channel subscriptions completely. */
const hasBuzzLink = (texts: readonly string[]) =>
  texts.some((text) => /buzz:|\/open(?:[/?#]|$)/i.test(text));

/** `read`, narrowed to the `#name` channels `texts` actually mention using the
 * shared Aho-Corasick index on the directory. Plain prose without `#` skips
 * scanning completely, and texts with escapes keep the original shared array. */
function narrowedNamed(
  read: () => readonly ReferenceChannel[],
  texts: readonly string[],
) {
  let source: readonly ReferenceChannel[] | undefined;
  let result: readonly ReferenceChannel[] = emptyChannels;
  return () => {
    const all = read();
    if (all !== source) {
      source = all;
      const seen = new Set<string>();
      const matched: ReferenceChannel[] = [];
      for (const text of texts) {
        if (!text.includes("#")) continue;
        for (const channel of mentionedChannels(text, all)) {
          if (seen.has(channel.id)) continue;
          seen.add(channel.id);
          matched.push(channel);
        }
      }
      result = matched.length ? retained(matched, result) : emptyChannels;
    }
    return result;
  };
}

/** `read`, narrowed to explicit `channelIds` in O(1) via `channelAt`. */
function narrowedChannelsById(
  read: () => readonly ReferenceChannel[],
  channelIds: readonly string[],
) {
  let source: readonly ReferenceChannel[] | undefined;
  let result: readonly ReferenceChannel[] = emptyChannels;
  return () => {
    const all = read();
    if (all !== source) {
      source = all;
      const seen = new Set<string>();
      const matched: ReferenceChannel[] = [];
      for (const id of channelIds) {
        const channel = channelAt(all, id);
        if (channel && !seen.has(channel.id)) {
          seen.add(channel.id);
          matched.push(channel);
        }
      }
      result = matched.length ? retained(matched, result) : emptyChannels;
    }
    return result;
  };
}

export type ReferenceDirectoryScope = {
  texts?: readonly string[];
  channelIds?: readonly string[];
};

/** The people, channels and agents a message's references resolve against.
 * Pass `scope` when the reader renders only known texts or channel IDs: plain
 * prose skips directory scans on mount, `#name` lookups reuse the shared
 * directory index, and unrelated channel changes leave the row untouched. */
export function useReferenceDirectory(
  session: RelaySession | ComposerSession | undefined,
  selectedProfiles?: ReadonlyMap<string, Profile>,
  scope?: readonly string[] | ReferenceDirectoryScope,
) {
  const profiles = useSyncExternalStore(
    selectedProfiles ? noop : (session?.profiles?.subscribe ?? noop),
    selectedProfiles
      ? () => selectedProfiles
      : (session?.profiles?.snapshot ?? profilesSnapshot),
    profilesSnapshot,
  );
  const queries = session?.channels;
  const isScopeObject = (
    value: typeof scope,
  ): value is ReferenceDirectoryScope =>
    value !== undefined && !Array.isArray(value);
  const scopedTexts = isScopeObject(scope) ? scope.texts : scope;
  const scopedIds = isScopeObject(scope) ? scope.channelIds : undefined;
  const textsKey =
    scopedTexts === undefined
      ? undefined
      : scopedTexts.length === 0
        ? null
        : scopedTexts.join("\0");
  const idsKey =
    scopedIds === undefined || scopedIds.length === 0
      ? ""
      : scopedIds.join("\0");

  // Two snapshots: each list stays identical while its labels are unchanged,
  // so a message that only replaces the joined list re-renders no row.
  const readChannels = useMemo(() => {
    const read = queries?.list
      ? () => referenceChannels(queries).channels
      : channelsSnapshot;
    if (textsKey === undefined && !idsKey) return read;
    const texts = textsKey ? textsKey.split("\0") : [];
    if (hasMarkdownEscapes(texts) || hasBuzzLink(texts)) return read;
    const ids = idsKey ? idsKey.split("\0") : [];
    if (!ids.length) return channelsSnapshot;
    return narrowedChannelsById(read, ids);
  }, [queries, textsKey, idsKey]);

  const readNamed = useMemo(() => {
    const read = queries?.list
      ? () => referenceChannels(queries).named
      : channelsSnapshot;
    if (textsKey === undefined) return read;
    if (textsKey === null) return channelsSnapshot;
    const texts = textsKey.split("\0");
    if (hasMarkdownEscapes(texts)) return read;
    if (!texts.some((text) => text.includes("#"))) return channelsSnapshot;
    return narrowedNamed(read, texts);
  }, [queries, textsKey]);

  const channels = useSyncExternalStore(
    readChannels === channelsSnapshot ? noop : (queries?.subscribeList ?? noop),
    readChannels,
    channelsSnapshot,
  );
  const named = useSyncExternalStore(
    readNamed === channelsSnapshot ? noop : (queries?.subscribeList ?? noop),
    readNamed,
    channelsSnapshot,
  );
  const library = session?.agentLibrary;
  const identities = useSyncExternalStore(
    library?.subscribe ?? noop,
    library ? () => agentIdentities(library) : agentsSnapshot,
    agentsSnapshot,
  );
  // One object per snapshot set, so memoized consumers skip unchanged renders.
  return useMemo(
    () => ({ profiles, channels, named, agents: identities }),
    [profiles, channels, named, identities],
  );
}

export function channelForLink(
  url: string,
  channels: readonly ReferenceChannel[],
  communityOrigin?: string,
) {
  const parsed = parseBuzzLink(url, communityOrigin);
  const target = parsed?.format === "legacy" ? parsed : undefined;
  return target && channels.find((item) => item.id === target.channelId);
}

export function channelLinkLabel(
  url: string,
  channels: readonly ReferenceChannel[],
  communityOrigin?: string,
) {
  const channel = channelForLink(url, channels, communityOrigin);
  const parsed = parseBuzzLink(url, communityOrigin);
  const target = parsed?.format === "legacy" ? parsed : undefined;
  return channel
    ? `${channel.channelType === "dm" || target?.messageId ? "" : "#"}${channel.name}`
    : undefined;
}

export function ReferenceText({
  text,
  mentions,
  directory,
  renderText,
  onOpenLink,
  extensions,
  session,
  scope,
  channelId,
  interactive = true,
  previewLink,
}: {
  text: string;
  mentions: readonly string[];
  directory: ReturnType<typeof useReferenceDirectory>;
  renderText(text: string): ReactNode;
  onOpenLink(url: string): boolean;
  extensions?: ConversationExtensions | undefined;
  session?: RelaySession | ComposerSession | undefined;
  scope?: string | undefined;
  channelId?: string | undefined;
  interactive?: boolean;
  previewLink?: ((url: string, label: ReactNode) => ReactNode) | undefined;
}) {
  const resolveName = useChannelIdentityNames(session, channelId);
  const references = messageReferences(
    text,
    mentions,
    directory.profiles,
    directory.named,
    directory.agents,
  );
  if (!references.length) return renderText(text);
  const parts: ReactNode[] = [];
  let offset = 0;
  for (const reference of references) {
    parts.push(
      <span key={`text:${offset}`}>
        {renderText(text.slice(offset, reference.start))}
      </span>,
    );
    const avatar =
      reference.kind === "channel" || previewLink
        ? undefined
        : avatarMedia(
            directory.profiles.get(reference.id)?.picture,
            session?.media,
          );
    const label =
      reference.kind === "channel"
        ? reference.label.slice(1)
        : resolveName(reference.id, reference.label.slice(1));
    const url = `buzz://channel/${encodeURIComponent(reference.id)}`;
    parts.push(
      reference.kind === "channel" ? (
        previewLink ? (
          <Fragment key={reference.start}>
            {previewLink(url, reference.label)}
          </Fragment>
        ) : (
          <MessageLink
            key={reference.start}
            url={url}
            label={reference.label}
            registry={extensions?.links}
            onOpenLink={onOpenLink}
            session={session}
            scope={scope}
            interactive={interactive}
            channelPrivate={!!reference.private}
          />
        )
      ) : (
        <span
          key={reference.start}
          className={styles.link}
          data-mention-kind={reference.kind}
          data-mention-self={reference.id === session?.viewer ? "" : undefined}
          data-mention-avatar={avatar ? "" : undefined}
          title={`${reference.kind === "agent" ? "Agent" : "Person"}: ${label}\n${reference.id}`}
        >
          <MentionLabel
            agent={reference.kind === "agent"}
            label={label}
            avatar={avatar}
          />
        </span>
      ),
    );
    offset = reference.end;
  }
  parts.push(
    <span key={`text:${offset}`}>{renderText(text.slice(offset))}</span>,
  );
  return <>{parts}</>;
}
