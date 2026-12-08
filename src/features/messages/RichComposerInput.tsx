import { useGifDraftPreview } from "../../bundled/emoji/GifDraftPreview";
import { useMentionArchives } from "./use-mention-archives";
import { memo, useContext, type ReactNode } from "react";
import { DraftMentionRoster } from "./draft-mention-roster";
import { archivedMention } from "./mention-admission";
import { useLayoutEffect, useMemo, useRef } from "react";
import { useNamesRevision } from "../identity-names/react";
import { useListedChannel } from "../relay/listed-channel";
import { InlineChip } from "../../shared/design-system/ui/InlineChip";
import { avatarMedia } from "../../shared/avatar-source";
import type { ConversationExtensions } from "../conversation/contracts";
import type { Profile } from "../relay/contracts";
import { emojiMatches, type CustomEmoji } from "../relay/emoji";
import { fullSession, type ComposerSession } from "./composer-session";
import { useHostTargetOpener } from "../conversation/opener";
import { profileKey } from "../profiles/target";
import { TeamPeek } from "../profiles/TeamPeek";
import { scanMarkdown } from "../relay/message-content";
import { MessageMarkdown } from "./MessageMarkdown";
import type { MentionDraft } from "./mention-draft";
import { useReferenceDirectory } from "./ReferenceText";
import {
  readComposerSnapshot,
  composerMarkdownContext,
  tokenRecipients,
} from "./composer-document";
import { messageLinkParts } from "./message-link-parts";
import { parseBuzzLink } from "../navigation/buzz-links";
import { splitPartition } from "../relay/partition";
import { messageReferences } from "./message-references";
import { namedWithoutNotifying } from "./profile-mentions";
import { EditableInput, type EditableInputProps } from "./EditableInput";
import { ComposerPluginChip } from "./ComposerPluginChip";

/** Token artwork with props that hold across keystrokes, so typing prose does
 * not re-render every link chip in a long draft. */
const TokenMarkdown = memo(function TokenMarkdown({
  source,
  channelId,
  emoji,
  directory,
  profiles,
  session,
  scope,
  extensions,
}: {
  source: string;
  channelId: string;
  emoji: readonly CustomEmoji[];
  directory: ReturnType<typeof useReferenceDirectory>;
  profiles: ReadonlyMap<string, Profile>;
  session: ComposerSession;
  scope: string;
  extensions: ConversationExtensions | undefined;
}) {
  return (
    <MessageMarkdown
      row={{
        id: "composer",
        authorId: "",
        createdAt: 0,
        channelId,
        content: source,
        mentions: [],
        emoji,
        participants: [],
        attachments: [],
        reactions: [],
        replyCount: 0,
      }}
      directory={directory}
      participantProfiles={profiles}
      session={session}
      scope={scope}
      extensions={extensions}
      media={session.media}
      onOpenLink={() => false}
      interactive={false}
    />
  );
});

/** Identity chip artwork from primitive props, so typing prose does not
 * re-render every mention in a long draft. */
const TokenChip = memo(function TokenChip({
  kind,
  id,
  label,
  avatar,
  qualifier,
  reveal,
  muted,
  onRemove,
}: {
  kind: "agent" | "person";
  id: string;
  label: string;
  avatar: string | undefined;
  qualifier: string | undefined;
  reveal: boolean;
  /** Why the chip is muted, read after the name; absent when it is not. */
  muted: string | undefined;
  /** Removes this recipient's mentions; absent for a chip that names no recipient. */
  onRemove: ((pubkey: string) => void) | undefined;
}) {
  return (
    <InlineChip
      address={{ kind, id }}
      face={{
        label,
        avatarUrl: avatar ?? null,
        loading: false,
        resolved: true,
      }}
      qualifier={
        qualifier
          ? {
              text: `· ${qualifier}`,
              reveal,
              accessibleLabel: `public key ending ${qualifier.split("").join(" ")}`,
            }
          : undefined
      }
      muted={muted}
      interactive={false}
      onRemove={onRemove && ((address) => onRemove(address.id))}
    />
  );
});

type TeamChipProps = {
  name: string;
  /** Named as the draft's other chips name them; `muted` ones won't be
   * notified. */
  members: readonly { pubkey: string; name: string; muted: boolean }[];
  /** Why the chip is muted, when none of its members will be notified. */
  muted: string | undefined;
  session: ComposerSession;
  channelId: string;
  /** Where its span starts in the draft. */
  start: number;
  /** Removes the whole team at `start`; absent while the draft can't change. */
  onRemove: ((start: number) => void) | undefined;
};
/** Members are read anew on each keystroke; the same ones are no change. */
const sameTeamChip = (a: TeamChipProps, b: TeamChipProps) =>
  a.name === b.name &&
  a.muted === b.muted &&
  a.session === b.session &&
  a.channelId === b.channelId &&
  a.start === b.start &&
  a.onRemove === b.onRemove &&
  a.members.length === b.members.length &&
  a.members.every(
    (member, index) =>
      member.pubkey === b.members[index]?.pubkey &&
      member.name === b.members[index]?.name &&
      member.muted === b.members[index]?.muted,
  );
/** A saved team's one chip; hovering it peeks at the agents it tags. */
const TeamChip = memo(function TeamChip({
  name,
  members,
  muted,
  session,
  channelId,
  start,
  onRemove,
}: TeamChipProps) {
  const opener = useHostTargetOpener();
  return (
    <TeamPeek
      hoverOnly
      trigger={
        <span>
          <InlineChip
            address={{ kind: "group", id: name }}
            face={{ label: name, loading: false, resolved: true }}
            qualifier={{
              accessibleLabel: `includes ${new Intl.ListFormat(undefined, {
                type: "conjunction",
              }).format(members.map((member) => member.name))}`,
            }}
            muted={muted}
            interactive={false}
            onRemove={onRemove && (() => onRemove(start))}
          />
        </span>
      }
      name={name}
      members={members.map((member) => member.pubkey)}
      unnotified={members.flatMap((member) =>
        member.muted ? [member.pubkey] : [],
      )}
      session={fullSession(session)}
      channelId={channelId}
      resolveName={(pubkey, fallback) =>
        members.find((member) => member.pubkey === pubkey)?.name ?? fallback
      }
      onOpen={opener.open}
    />
  );
}, sameTeamChip);

/** Decorations never change source text or infer notification recipients from names. */
export function RichComposerInput({
  draft,
  session,
  scope,
  channelId,
  extensions,
  emoji,
  muted,
  mutedPlace = "channel",
  notified,
  onRemoveMention,
  onRemoveQuiet,
  onRemoveTeam,
  ...input
}: EditableInputProps & {
  draft: MentionDraft;
  session: ComposerSession;
  scope: string;
  channelId: string;
  extensions: ConversationExtensions | undefined;
  emoji: readonly CustomEmoji[];
  /** Recipients outside the channel who would be sent as references. */
  muted?: readonly string[] | undefined;
  /** What those recipients are outside of. */
  mutedPlace?: "channel" | "DM" | "chat" | undefined;
  /** Who the message notifies: the draft's recipients, or while editing the
   * ones the message was sent with, since an edit carries no tags. A profile
   * link to one of them stays solid, as the sent message draws it. */
  notified?: readonly string[] | undefined;
  /** A stable callback; each recipient chip offers it while editable. */
  onRemoveMention?: ((pubkey: string) => void) | undefined;
  /** A quiet chip's X, by the draft offset its span starts at. */
  onRemoveQuiet?: ((start: number) => void) | undefined;
  /** A team chip's X, by the draft offset its span starts at. */
  onRemoveTeam?: ((start: number) => void) | undefined;
}) {
  const gifDraftPreview = useGifDraftPreview(extensions?.tools);
  const directory = useReferenceDirectory(session);
  const members = useListedChannel(
    session.channels,
    channelId,
    (channel) => channel?.members,
  );
  const archives = useMentionArchives(session);
  const roster = useContext(DraftMentionRoster)?.recipients;
  // Recipients, not keystrokes, change chip names: typing prose must not
  // copy every profile or scan every member of a large channel.
  const recipientKey = JSON.stringify(
    [...draft.recipients, ...(draft.quiet ?? [])].map(({ pubkey, name }) => [
      pubkey,
      name,
    ]),
  );
  // Chip labels and facts come from names.lookup.
  const names = useNamesRevision(session.names, recipientKey !== "[]");
  const { profiles, qualifiers, labels } = useMemo(() => {
    void archives;
    void names;
    const recipients = JSON.parse(recipientKey) as [string, string][];
    const profiles = new Map(directory.profiles);
    for (const [pubkey, name] of recipients)
      profiles.set(pubkey, { ...profiles.get(pubkey), name });
    if (!recipients.length)
      return {
        profiles,
        qualifiers: new Map<string, string | undefined>(),
        labels: new Map<string, string>(),
      };
    // Chips name selections among the people who read this destination. Draft
    // recipients stay in even when archived, so their chips keep a name.
    const candidates = [
      ...new Set([
        ...(roster?.map((p) => p.pubkey) ?? members ?? []).filter(
          (pubkey) => !archivedMention(session, pubkey),
        ),
        ...recipients.map(([pubkey]) => pubkey),
      ]),
    ];
    const displayFacts = recipients
      .filter(([pubkey]) => !session.names?.lookup(pubkey, candidates))
      .map(([pubkey, name]) => ({ pubkey, name }));
    return {
      profiles,
      qualifiers: new Map(
        recipients.map(([pubkey]) => [
          pubkey,
          session.names?.lookup(pubkey, candidates, displayFacts)?.qualifier,
        ]),
      ),
      labels: new Map(
        recipients.map(([pubkey, name]) => [
          pubkey,
          session.names?.lookup(pubkey, candidates, displayFacts)?.name ?? name,
        ]),
      ),
    };
  }, [
    session,
    directory.profiles,
    recipientKey,
    roster,
    members,
    archives,
    names,
  ]);
  const previous = useRef(labels);
  const revealed = useRef(
    new Set([...qualifiers].filter(([, suffix]) => suffix).map(([key]) => key)),
  );
  // Keep the motion decision through editor-driven rerenders of the same
  // draft and labels; a new draft or naming result starts a new decision.
  const labelState = JSON.stringify([...labels]);
  const reveal = useMemo(
    () =>
      new Set(
        (JSON.parse(labelState) as [string, string][])
          .filter(
            ([key, label]) =>
              draft.recipients.some((recipient) => recipient.pubkey === key) &&
              previous.current.has(key) &&
              previous.current.get(key) !== label &&
              !revealed.current.has(key),
          )
          .map(([key]) => key),
      ),
    [draft, labelState],
  );
  // Media URLs derive from the URL alone, so this list changes with the catalog.
  const renderableEmoji = useMemo(
    () => emoji.filter((entry) => !!session.media(entry.url)),
    [emoji, session],
  );
  const emojiByShortcode = useMemo(
    () => new Map(renderableEmoji.map((entry) => [entry.shortcode, entry])),
    [renderableEmoji],
  );
  // Only Markdown literals and links come from this scan. Appending words to
  // the last plain text of a paragraph can't create or close either. Bare
  // URLs, names and emoji still match against the complete, current text.
  const scanned = useRef<{
    text: string;
    scan: ReturnType<typeof scanMarkdown>;
    endsInProse: boolean;
  }>(undefined);
  // Channel references scan every channel name against the text; reuse them
  // until the text or the directory changes.
  const referenced = useRef<{
    text: string;
    inputs: unknown[];
    references: ReturnType<typeof messageReferences>;
  }>(undefined);
  useLayoutEffect(() => {
    previous.current = labels;
    if (!draft.text) revealed.current.clear();
    for (const [key, suffix] of qualifiers)
      if (suffix) revealed.current.add(key);
  });
  function decorationsFor(draft: MentionDraft) {
    // No URL/emoji colon, channel sigil, Markdown label or entity.
    if (
      !draft.recipients.length &&
      !draft.quiet?.length &&
      !/[[#:&]/.test(draft.text)
    )
      return [];
    const doc = readComposerSnapshot(draft.document);
    const context = doc
      ? composerMarkdownContext(doc)
      : { text: draft.text, protected: [] };
    const { text } = context;
    const extendingProse =
      scanned.current?.endsInProse &&
      text.startsWith(scanned.current.text) &&
      /^[\p{L}\p{N} ]+$/u.test(text.slice(scanned.current.text.length));
    if (
      !scanned.current ||
      (scanned.current.text !== text && !extendingProse)
    ) {
      const scan = scanMarkdown(text);
      const last = scan.tree.children?.at(-1);
      scanned.current = {
        text,
        scan,
        endsInProse:
          !scan.tooDeep &&
          last?.type === "paragraph" &&
          last.children?.at(-1)?.type === "text" &&
          /(?:^|\s)\p{L}[\p{L}\p{N}]* *$/u.test(text),
      };
    }
    const { tree, links, tooDeep } = scanned.current.scan;
    const literals: { start: number; end: number }[] = [...context.protected];
    const gifPreviews = new Map<number, { end: number; content: ReactNode }>();
    const pending = [tree];
    while (pending.length) {
      const node = pending.pop();
      if (!node) continue;
      if (node.type === "image" && !tooDeep) {
        const start = node.position?.start.offset;
        const end = node.position?.end.offset;
        const content = gifDraftPreview?.(node.url, node.alt, session.media);
        if (
          content &&
          start !== undefined &&
          end !== undefined &&
          !context.protected.some(
            (range) => start < range.end && end > range.start,
          )
        )
          gifPreviews.set(start, { end, content });
      }
      if (
        [
          "code",
          "inlineCode",
          "image",
          "imageReference",
          "definition",
          "html",
        ].includes(node.type)
      ) {
        const start = node.position?.start.offset,
          end = node.position?.end.offset;
        if (start !== undefined && end !== undefined)
          literals.push({ start, end });
      } else pending.push(...(node.children ?? []));
    }
    const ranges: {
      start: number;
      end: number;
      mention?: string;
      editAsText?: boolean;
    }[] = [];
    // Most matches arrive in source order; don't search all earlier links.
    let furthest = 0;
    const add = (
      start: number,
      end: number,
      mention?: string,
      editAsText = false,
    ) => {
      if (
        // Explicit recipients disclose notification intent even inside Markdown literals.
        (mention ||
          (!tooDeep &&
            !literals.some(
              (range) => start < range.end && end > range.start,
            ))) &&
        (start >= furthest ||
          !ranges.some((range) => start < range.end && end > range.start))
      ) {
        furthest = Math.max(furthest, end);
        ranges.push({
          start,
          end,
          editAsText,
          ...(mention ? { mention } : {}),
        });
      }
    };
    for (const recipient of draft.recipients)
      add(recipient.start, recipient.end, recipient.pubkey);
    // Names typed with `@.` are chips too, drawn as references.
    const quiet = new Set<number>();
    for (const person of draft.quiet ?? []) {
      quiet.add(person.start);
      add(person.start, person.end, person.pubkey);
    }
    // Identity links are display references, not new notification recipients.
    // Keep their exact source token so editing surrounding prose preserves it.
    const profileLinks = new Map<number, { pubkey: string; label: string }>();
    for (const link of links) {
      const pubkey = link.url && profileKey(link.url);
      const start = link.position?.start.offset;
      const end = link.position?.end.offset;
      if (!pubkey || start === undefined || end === undefined) continue;
      let label = "";
      const pending = [...(link.children ?? [])].reverse();
      while (pending.length) {
        const node = pending.pop();
        if (node?.value) label += node.value;
        else pending.push(...(node?.children ?? []).slice().reverse());
      }
      profileLinks.set(start, { pubkey, label: label.replace(/^@/, "") });
      add(start, end, undefined, true);
    }
    // A labeled channel link is one chip, like a mention: editing never
    // exposes its Markdown or separates its label from its channel.
    const communityOrigin = splitPartition(
      scope ?? session.scope ?? "",
    )?.communityOrigin;
    messageLinkParts(
      context.text,
      (start, end, _label, url) => {
        const link = parseBuzzLink(url, communityOrigin);
        add(
          start,
          end,
          undefined,
          !(link?.format === "legacy" && !link.messageId),
        );
      },
      (start, end) => add(start, end, undefined, true),
    );
    const inputs = [profiles, directory.named, directory.agents];
    if (
      referenced.current?.text !== context.text ||
      referenced.current.inputs.some((input, i) => input !== inputs[i])
    )
      referenced.current = {
        text: context.text,
        inputs,
        references: messageReferences(
          context.text,
          [],
          profiles,
          directory.named,
          directory.agents,
        ),
      };
    for (const reference of referenced.current.references)
      add(reference.start, reference.end, undefined, true);
    for (const match of emojiMatches(context.text, emojiByShortcode))
      add(match.start, match.end);
    for (const [start, { end }] of gifPreviews)
      if (!ranges.some((range) => start < range.end && end > range.start))
        ranges.push({ start, end });
    const decorations = ranges
      .sort((a, b) => a.start - b.start)
      .map(({ start, end, mention, editAsText }) => {
        const preview = gifPreviews.get(start);
        if (preview && preview.end === end && !mention)
          return { start, end, editAsText: false, content: preview.content };
        const { team } = tokenRecipients(
          draft.recipients,
          draft.text.slice(start, end),
          { start, end },
        );
        if (team) {
          const members = team.members.map((item) => ({
            pubkey: item.pubkey,
            name: labels.get(item.pubkey) ?? item.name,
            muted: !!muted?.includes(item.pubkey),
          }));
          return {
            start,
            end,
            editAsText: false,
            content: (
              <TeamChip
                name={team.name}
                members={members}
                session={session}
                channelId={channelId}
                muted={
                  members.every((member) => member.muted)
                    ? `not in this ${mutedPlace}, won't be notified`
                    : undefined
                }
                start={start}
                onRemove={input.disabled ? undefined : onRemoveTeam}
              />
            ),
          };
        }
        const profile = mention ? undefined : profileLinks.get(start);
        const identity = mention ?? profile?.pubkey;
        const label = profile?.label ?? draft.text.slice(start + 1, end);
        const resolved = mention ? (labels.get(mention) ?? label) : label;
        const qualifier = mention ? qualifiers.get(mention) : undefined;
        const faceLabel = qualifier
          ? resolved.slice(0, -(qualifier.length + 3))
          : resolved;
        return {
          start,
          end,
          editAsText: !!editAsText,
          content: identity ? (
            <TokenChip
              kind={
                directory.profiles.get(identity)?.isAgent ||
                directory.agents.some((agent) => agent.pubkey === identity)
                  ? "agent"
                  : "person"
              }
              id={identity}
              label={faceLabel}
              avatar={avatarMedia(
                directory.profiles.get(identity)?.picture,
                session.media,
              )}
              qualifier={qualifier}
              reveal={!!mention && reveal.has(mention)}
              muted={
                // A quiet name or a profile link names someone, notified
                // only when the message also tags them, as the sent message
                // will show it (profile-mentions.ts).
                (profile || quiet.has(start)) &&
                namedWithoutNotifying({ mentions: notified ?? [] }, identity)
                  ? "won't be notified"
                  : mention && muted?.includes(mention)
                    ? `not in this ${mutedPlace}, won't be notified`
                    : undefined
              }
              onRemove={
                input.disabled
                  ? undefined
                  : quiet.has(start)
                    ? onRemoveQuiet && (() => onRemoveQuiet(start))
                    : mention
                      ? onRemoveMention
                      : undefined
              }
            />
          ) : (
            <TokenMarkdown
              source={draft.text.slice(start, end)}
              channelId={channelId}
              emoji={renderableEmoji}
              directory={directory}
              profiles={profiles}
              session={session}
              scope={scope}
              extensions={extensions}
            />
          ),
        };
      });
    return decorations;
  }
  return (
    <EditableInput
      {...input}
      draft={draft}
      decorationsFor={decorationsFor}
      renderChip={(token, returnCaret) => (
        <ComposerPluginChip
          token={token}
          registry={extensions?.accessories}
          returnCaret={returnCaret}
          remove={() =>
            input.ref.current?.removeChips(
              (item) =>
                item.kind === "plugin" &&
                item.owner === token.owner &&
                item.id === token.id,
            ) ?? false
          }
        />
      )}
    />
  );
}
