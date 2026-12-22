import { MAX_QUIET, QUIET_LIMIT } from "../messages/quiet-mentions";
import { hostComposerProvenance } from "../messages/mention-draft";
import { sendWithOwnerMentions } from "../relay/owner-mentions";
import { AvatarStack } from "../../shared/design-system/ui/AvatarStack";
import { agentUnavailable } from "../agents/choices";
import { avatarMedia } from "../../shared/avatar-source";
import { useChannelWindow } from "../relay/react";
import { useListedChannel } from "../relay/listed-channel";
import type { ChannelSummary, Profile } from "../relay/contracts";
import { sameDirectMessage } from "../relay/direct-message-policy";
import {
  ConversationChannel,
  ConversationTimeline,
} from "../conversation/Conversation";
import type { ConversationHostServices } from "../conversation/ConversationHost";
import { composerMarkdown } from "../messages/composer-markdown";
import { restoreChatLinks } from "../messages/composer-chat-cards";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { attachmentMessage, imetaAttachments } from "../relay/attachments";
import type { OutgoingEvent } from "../relay/outbox";
import type { RelaySession } from "../relay/session";
import type { ConversationExtensions } from "../conversation/contracts";
import { DraftMentionRoster } from "../messages/draft-mention-roster";
import { reserveDirectMessageMentions } from "../messages/mention-admission";
import {
  MAX_ATTACHMENT_FILES,
  attachmentDraft,
  clearAttachmentDraft,
  subscribeAttachmentDraftCounts,
  transferAttachmentDraft,
  type AttachmentDraft,
} from "../messages/attachment-draft";
import { MessageComposer } from "../messages/MessageComposer";
import { TOO_OLD_TO_RETRY, tooOldToRetry } from "../messages/delivery";
import { signMessageTokens } from "../messages/message-tokens";
import {
  draftTeams,
  hasDraftContent,
  joinDrafts,
  mentionDraft,
  savedDraft,
  type MentionDraft,
} from "../messages/mention-draft";
import {
  NEW_MESSAGE_CHANNEL,
  NEW_MESSAGE_DRAFT,
  NEW_MESSAGE_DRAFT_FOR,
  NEW_MESSAGE_DRAFT_FOR_CHANNEL,
  clearView,
  newMessageChannelDraftKeyFor,
  newMessageDraftKeyFor,
  readView,
  writeView,
} from "../../shared/view-state";
import type { MessageIntent } from "../channel-navigation/routes";
import { validChannelKey } from "../channel-navigation/new-message-route";
import { Button } from "../../shared/design-system/ui/Button";
import {
  useVerifiedNames,
  withVerifiedNames,
} from "../profiles/useVerifiedNames";
import { abbreviatedPublicKey } from "../../shared/identity/public-key";
import { RecipientPicker, type RecipientChannel } from "./RecipientPicker";
import { postableChannel, recipientChannel } from "./channel-targets";
import { recipientView, type Recipient } from "./usePeople";
import { usePassThroughUntilDrafted } from "../messages/draft-visit";
import type { PageNavigation } from "../navigation/service";
import styles from "./NewMessage.module.css";

const recoveryKey = "direct-message:new";
/** The send too old to retry whose message is already in its draft. */
const STALE_KEPT = "direct-message:stale-kept";
const DRAFT_NOT_KEPT =
  "Your draft couldn’t be kept for its recipients. Try again.";
const noRoom = (people: readonly Recipient[], channel?: RecipientChannel) =>
  `Your unsent message to ${channel ? `#${channel.name}` : people.map((person) => person.name).join(", ")} doesn’t fit in your newer draft to them. Remove some of that draft’s files or text, then send again.`;
const FILES_RETURNED =
  "Files from the message that wasn’t sent are back in this draft. Check them, then send again.";
/** Where the draft to a channel, or to `people`, is kept, shown or not. A draft
 * to nobody yet, written before anyone is chosen, keeps the page's single
 * unaddressed key, which earlier builds also used. */
const draftKeyFor = (
  [first, ...rest]: readonly Recipient[],
  channel?: RecipientChannel,
) =>
  channel
    ? newMessageChannelDraftKeyFor(channel.id)
    : first
      ? newMessageDraftKeyFor([
          first.pubkey,
          ...rest.map((person) => person.pubkey),
        ])
      : NEW_MESSAGE_DRAFT;

type Pending = {
  id: string;
  channelId: string;
  workspace?: string;
  starred?: true;
  /** Set when the message was sent to a channel rather than to people. */
  channel?: RecipientChannel;
  recipients: string;
  draft: MentionDraft;
  attachments: readonly (readonly string[])[];
};
const keyFor = (people: readonly Recipient[], channel?: RecipientChannel) =>
  channel
    ? `channel:${channel.id}`
    : people
        .map((person) => person.pubkey)
        .sort()
        .join(":");
/** The facts a channel pick keeps, if `value` holds them. */
function validChannel(value: unknown): RecipientChannel | undefined {
  const item = value as Partial<RecipientChannel> | null | undefined;
  return item &&
    typeof item.id === "string" &&
    validChannelKey(item.id) &&
    typeof item.name === "string"
    ? {
        id: item.id,
        name: item.name.slice(0, 500),
        ...(item.private === true ? { private: true } : {}),
      }
    : undefined;
}
/** A saved channel, kept as a list of at most one like the saved people, so
 * an emptied To is told from one never saved. */
function savedChannel(
  scope: string,
  key: string,
  fallback?: RecipientChannel,
): RecipientChannel | undefined {
  const saved = readView<unknown>(scope, key, fallback ? [fallback] : []);
  return Array.isArray(saved) ? validChannel(saved[0]) : undefined;
}
function savedRecipients(scope: string, viewer?: string) {
  return validRecipients(
    readView<unknown>(scope, "direct-message:recipients", []),
    viewer,
  );
}
/** Whether `intent` is a choice newer than the last one this draft took. */
function untaken(scope: string, intent: MessageIntent | undefined) {
  const taken = readView<unknown>(scope, "direct-message:addressed-at", 0);
  return !!intent && !(typeof taken === "number" && intent.at <= taken);
}
/** A recipient as their loaded profile describes them. A verified name can
 * arrive before the kind 0 that says whether they have a picture; until then,
 * the picture they were chosen with stays. */
function profiled(
  person: Recipient,
  current: Profile | undefined,
  queries: Pick<RelaySession["profiles"], "event">,
): Recipient {
  if (!current) return person;
  const described = !current.verified || !!queries.event?.(person.pubkey);
  const { picture: chosenPicture, ...chosen } = person;
  const picture = described ? current.picture : chosenPicture;
  return {
    ...chosen,
    ...(picture ? { picture } : {}),
    ...(current.verified ? {} : { name: current.name }),
  };
}
function validRecipients(saved: unknown, viewer?: string) {
  if (!Array.isArray(saved)) return [];
  return [
    ...new Map(
      saved
        .filter(
          (person): person is Recipient =>
            person &&
            typeof person.pubkey === "string" &&
            /^[0-9a-f]{64}$/.test(person.pubkey) &&
            person.pubkey !== viewer &&
            typeof person.name === "string",
        )
        .map((person) => [person.pubkey, recipientView(person)]),
    ).values(),
  ].slice(0, 8);
}
// Earlier development builds wrote a separate pointer. Keep it confirmation-only;
// its absence from the journal must never authorize a replacement message.
function savedLegacy(
  scope: string,
  viewer?: string,
): (Pending & { people: Recipient[] }) | undefined {
  const value = readView<Partial<Pending> | null>(
    scope,
    "direct-message:pending",
    null,
  );
  if (
    value &&
    typeof value.id === "string" &&
    /^[0-9a-f]{64}$/.test(value.id) &&
    typeof value.channelId === "string" &&
    /^[0-9a-f-]{36}$/.test(value.channelId) &&
    typeof value.recipients === "string" &&
    value.recipients.length <= 519 &&
    value.draft
  )
    return {
      id: value.id,
      channelId: value.channelId,
      recipients: value.recipients,
      draft: mentionDraft(value.draft),
      attachments: [],
      people: savedRecipients(scope, viewer),
    };
}

function recovered(
  operations: readonly OutgoingEvent[],
  viewer?: string,
): (Pending & { people: Recipient[] }) | undefined {
  const item = operations.find((item) => item.recovery?.key === recoveryKey);
  if (!item?.recovery) return undefined;
  const value = JSON.parse(item.recovery.value);
  const people = validRecipients(value.people, viewer);
  const channel = validChannel(value.channel);
  const channelId = item.event.tags.find(([name]) => name === "h")?.[1];
  // To holds people or one channel, which is the channel the event is in.
  if (
    item.event.kind !== 9 ||
    !channelId ||
    (channel ? people.length > 0 || channel.id !== channelId : !people.length)
  )
    throw new Error("The saved new message could not be restored.");
  return {
    id: item.event.id,
    channelId,
    ...(channel
      ? { channel }
      : typeof value.workspace === "string" &&
          value.workspace.trim() &&
          value.workspace.length <= 256
        ? { workspace: value.workspace }
        : value.starred === true
          ? { starred: true as const }
          : {}),
    recipients: keyFor(people, channel),
    draft: mentionDraft(value.draft),
    attachments: item.event.tags.filter(([name]) => name === "imeta"),
    people,
  };
}

/** Whether every retry of `item` is refused because it is too old. */
const refused = (item: OutgoingEvent | undefined) =>
  !!item &&
  tooOldToRetry({ delivery: item.delivery, deliveryError: item.error });

/** A new message to people or one channel, written before or after choosing
 * them, sent through the durable outbox. */
export function NewMessage({
  session,
  scope,
  extensions,
  channels,
  channelsReady = false,
  onPreparing,
  host,
  onOpenThread,
  onStarted,
  visit,
  intent,
  workspace,
  starred,
  onOpenProfile,
}: {
  session: RelaySession;
  scope: string;
  /** The person this visit was opened from, such as by their profile's Message. */
  intent?: MessageIntent | undefined;
  workspace?: string | undefined;
  /** File the conversation in Favorites once it is delivered. */
  starred?: boolean | undefined;
  /** The visit presenting this composer, a Back stop only once drafted. */
  visit?: PageNavigation | undefined;
  extensions?: ConversationExtensions | undefined;
  channels: readonly ChannelSummary[];
  /** Whether `channels` is the complete list (ready, not a partial roster),
   * so a channel it lacks is gone. */
  channelsReady?: boolean | undefined;
  host: ConversationHostServices;
  onPreparing?(pubkeys: readonly string[]): void;
  onOpenThread(
    channelId: string,
    messageId: string,
    threadRootId: string,
    intent?: "reply",
  ): void;
  onStarted(channelId: string, messageId: string): void;
  /** Opens a recipient's profile from this page. */
  onOpenProfile?: ((target: string) => boolean) | undefined;
}) {
  // A message held for delivery or retry stays a Back stop even when its
  // draft view is gone or it carries only attachments.
  const held = useRef(false);
  const holds = useCallback(() => held.current, []);
  const [recipients, setRecipients] = useState(() =>
    savedRecipients(scope, session.viewer),
  );
  // To holds people or one channel, never both: choosing a channel makes it
  // the single target.
  const [channel, setChannel] = useState(() =>
    recipients.length ? undefined : savedChannel(scope, NEW_MESSAGE_CHANNEL),
  );
  // Whom the shown draft is for, which names where it is kept: its To, or
  // while To is emptied to replace someone, the recipients it last had.
  const [draftFor, setDraftFor] = useState(() =>
    recipients.length || channel
      ? recipients
      : validRecipients(
          readView<unknown>(scope, NEW_MESSAGE_DRAFT_FOR, []),
          session.viewer,
        ),
  );
  const [draftForChannel, setDraftForChannel] = useState(() =>
    recipients.length || draftFor.length
      ? undefined
      : (channel ?? savedChannel(scope, NEW_MESSAGE_DRAFT_FOR_CHANNEL)),
  );
  const draftKey = draftKeyFor(draftFor, draftForChannel);
  // Whether anyone, or a channel, is chosen to send to.
  const addressedTo = recipients.length > 0 || !!channel;
  // A channel this visit was opened for, still being looked up: until it is
  // taken, To may still show whoever came before, so nothing is sent.
  const lookingUpChannel = !!intent?.channel && untaken(scope, intent);
  // Choosing in To while a draft's channel is still looked up is the choice:
  // the lookup no longer addresses the page, so it can't take over later.
  function takeChoice() {
    if (lookingUpChannel && intent)
      writeView(scope, "direct-message:addressed-at", intent.at);
  }
  const shownKey = useRef(draftKey);
  shownKey.current = draftKey;
  const draftEdited = usePassThroughUntilDrafted(
    visit,
    session,
    scope,
    draftKey,
    { held: holds },
  );
  // Recipients keep the facts they were chosen with; their labels follow the
  // current verification and otherwise the current profile name, and their
  // pictures the current profile, falling back to those facts.
  const verified = useVerifiedNames(session, recipients);
  const profiles = useSyncExternalStore(
    session.profiles.subscribe,
    session.profiles.snapshot,
  );
  // Saved recipients lost their pictures with the rest of the directory's
  // metadata, so read their profiles again.
  const [restored] = useState(() => recipients.map((person) => person.pubkey));
  useEffect(() => {
    if (restored.length) void session.profiles.ensure(restored).catch(() => {});
  }, [session, restored]);
  const named = useMemo(
    () =>
      withVerifiedNames(
        recipients.map((person) =>
          profiled(person, profiles.get(person.pubkey), session.profiles),
        ),
        verified,
        profiles,
      ),
    [recipients, verified, profiles, session.profiles],
  );
  const recipientNames = channel
    ? `#${channel.name}`
    : named.map((person) => person.name).join(", ");
  // Channels To offers: those you can post in now.
  const options = useMemo(
    () => channels.filter(postableChannel).map(recipientChannel),
    [channels],
  );
  // Who a draft may mention: the chosen people, or a chosen channel's members.
  const channelMembers = useListedChannel(
    session.channels,
    channel?.id,
    (item) => item?.members,
  );
  // Names for the first of them, so the mention list is not left empty.
  useEffect(() => {
    if (!channelMembers?.length) return;
    const unknown = channelMembers
      .filter((pubkey) => !session.profiles.snapshot().has(pubkey))
      .slice(0, 100);
    if (unknown.length) void session.profiles.ensure(unknown).catch(() => {});
  }, [session, channelMembers]);
  // One person in To starts a one-to-one DM with them.
  const partner =
    !channel && recipients.length === 1 ? recipients[0]?.pubkey : undefined;
  const roster = useMemo(
    () => ({
      recipients: channel
        ? (channelMembers ?? []).flatMap((pubkey) => {
            const name =
              pubkey === session.viewer
                ? undefined
                : profiles.get(pubkey)?.name;
            return name ? [{ pubkey, name }] : [];
          })
        : recipients,
      ...(partner ? { partner } : {}),
    }),
    [channel, channelMembers, recipients, partner, profiles, session.viewer],
  );
  // Text still in the To field may be a recipient not chosen yet, so Send
  // waits for it to become one or be cleared.
  const [typed, setTyped] = useState(false);
  const [legacy, setLegacy] = useState(() =>
    savedLegacy(scope, session.viewer),
  );
  const initialLegacy = useRef(legacy);
  const [ready, setReady] = useState(false);
  const [restoredDraft, setRestoredDraft] = useState<MentionDraft>();
  const [draftRevision, setDraftRevision] = useState(0);
  // A draft opened from a person starts in the message, so To keeps its list
  // closed rather than open it only to lose focus.
  const [addressing] = useState(
    () => !!intent?.to.length && untaken(scope, intent),
  );
  const [composerFocus, setComposerFocus] = useState(0);
  const focusComposer = useCallback(() => {
    setComposerFocus((request) => request + 1);
  }, []);
  const retiring = useRef<string | undefined>(undefined);
  const [busy, setBusy] = useState<"uploading" | "sending" | undefined>();
  const [error, setError] = useState("");
  const [uploadFailed, setUploadFailed] = useState(false);
  const [draftChannel] = useState(() => crypto.randomUUID());
  // Mentions follow the DM this message starts, from its first render.
  const reservation = useRef<() => void>(undefined);
  reservation.current ??= reserveDirectMessageMentions(draftChannel);
  useEffect(() => {
    reservation.current ??= reserveDirectMessageMentions(draftChannel);
    const release = reservation.current;
    return () => {
      release();
      reservation.current = undefined;
    };
  }, [draftChannel]);
  const attempt = useRef<AbortController | null>(null);
  const outbox = session.outbox;
  const sendRecord = (id: string | undefined) =>
    outbox?.snapshot().find((item) => item.event.id === id);
  /** Whether a held send can be edited, and replaced once it is. */
  const editable = (id: string) =>
    session.directMessages.delivery(id) === "failed" || refused(sendRecord(id));
  const operations = useSyncExternalStore(
    outbox?.subscribe ?? noSubscribe,
    outbox?.snapshot ?? emptySnapshot,
    emptySnapshot,
  );
  let pending: (Pending & { people: Recipient[] }) | undefined;
  try {
    pending = recovered(operations, session.viewer) ?? legacy;
  } catch {
    /* Readiness presents invalid recovery. */
  }
  held.current = !!pending;
  const record = sendRecord(pending?.id);
  // Every retry of this send is refused, so it is edited like a failed one
  // and Send replaces it instead of retrying it.
  const stale = refused(record);
  const failed = pending && editable(pending.id);
  const locked = !ready || !!busy || (!!pending && !failed);
  // A message held for delivery keeps its recipients, so its Retry never
  // waits on a lookup that can't readdress it. One too old to retry does not.
  const holding = !!pending && !stale;
  const resolvingChannel = !holding && lookingUpChannel;
  const keeping = { session, scope, channel: draftChannel };
  // Attaching saves no text, so files alone get a record of their own, or
  // Drafts & sent would not list the draft.
  useEffect(() => {
    const keep = () => {
      if (
        keptFiles(
          { session, scope, channel: draftChannel },
          draftKey,
        ).snapshot().length &&
        readView<unknown>(scope, draftKey, null) === null
      )
        writeView(scope, draftKey, mentionDraft(""));
    };
    keep();
    return subscribeAttachmentDraftCounts(session, keep);
  }, [session, scope, draftChannel, draftKey]);
  // Once per sent message: this page and another mount can both see it
  // acknowledged, and a second pass would clear the draft that returned.
  const retired = useRef<string | undefined>(undefined);
  const retire = useCallback(
    (id: string) => {
      if (retired.current === id) return;
      retired.current = id;
      clearAttachmentDraft(session, `${scope}:${shownKey.current}`);
      retiring.current = undefined;
      draftEdited(undefined);
      setRecipients([]);
      setChannel(undefined);
      setDraftFor([]);
      setDraftForChannel(undefined);
      // The page opens on a new message, never on the one sent.
      setRestoredDraft(undefined);
      setDraftRevision((revision) => revision + 1);
    },
    [session, scope, draftEdited],
  );
  useLayoutEffect(() => {
    const confirmed = pending && session.directMessages.delivery(pending.id);
    if (pending) {
      retiring.current =
        confirmed === "accepted" || confirmed === "seen"
          ? pending.id
          : undefined;
    } else if (retiring.current) {
      const id = retiring.current;
      // A different mount may have completed acknowledgement while this page
      // restored its recovery payload. Never leave that payload as a fresh draft.
      retire(id);
    }
  }, [pending, session.directMessages, retire]);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        await outbox?.ready();
        if (!active) return;
        // Earlier builds kept the page's one draft under a single key; it
        // moves once to its recipients, unless they have a draft already.
        // From this build that key holds the draft to nobody yet and the page
        // names whom each draft is for, so only a legacy build's state moves
        // (as drafts.ts newMessageRecipients reads it).
        const legacyFor =
          readView<unknown>(scope, NEW_MESSAGE_DRAFT_FOR, null) === null
            ? savedRecipients(scope, session.viewer)
            : [];
        if (legacyFor.length)
          try {
            moveDraft(
              { session, scope, channel: draftChannel },
              NEW_MESSAGE_DRAFT,
              draftKeyFor(legacyFor),
            );
          } catch {
            /* It stays, still listed in Drafts & sent for them. */
          }
        const saved =
          recovered(outbox?.snapshot() ?? [], session.viewer) ??
          initialLegacy.current;
        if (saved) {
          const stale = refused(
            outbox?.snapshot().find((item) => item.event.id === saved.id),
          );
          const failed =
            stale || session.directMessages.delivery(saved.id) === "failed";
          const people = failed
            ? validRecipients(
                readView(scope, "direct-message:recipients", saved.people),
                session.viewer,
              )
            : saved.people;
          const to = people.length
            ? undefined
            : failed
              ? savedChannel(scope, NEW_MESSAGE_CHANNEL, saved.channel)
              : saved.channel;
          const owner =
            people.length || to
              ? people
              : validRecipients(
                  readView(scope, NEW_MESSAGE_DRAFT_FOR, saved.people),
                  session.viewer,
                );
          const ownerChannel =
            people.length || owner.length
              ? undefined
              : (to ??
                savedChannel(
                  scope,
                  NEW_MESSAGE_DRAFT_FOR_CHANNEL,
                  saved.channel,
                ));
          setRecipients(people);
          setChannel(to);
          setDraftFor(owner);
          setDraftForChannel(ownerChannel);
          // Once the page has moved on from a stale send, its message is the
          // draft to its own recipients, never to whoever is in To now. Once
          // it is in that draft, deleting the draft deletes it too.
          const unsaved =
            stale &&
            (keyFor(owner, ownerChannel) !== saved.recipients ||
              readView(scope, STALE_KEPT, "") === saved.id)
              ? ""
              : saved.draft;
          setRestoredDraft(
            failed
              ? mentionDraft(
                  readView(scope, draftKeyFor(owner, ownerChannel), unsaved),
                )
              : saved.draft,
          );
        }
        setReady(true);
      } catch (reason) {
        if (active)
          setError(
            reason instanceof Error
              ? reason.message
              : "Could not restore the message.",
          );
      }
    })();
    return () => {
      active = false;
      attempt.current?.abort();
    };
  }, [outbox, session, scope, draftChannel]);
  function validateAgents() {
    const controlled = new Set(
      session.agentChoices
        .snapshot()
        // Forward-looking: neither archived nor being deleted.
        .selectable.map((agent) => agent.pubkey),
    );
    if (
      recipients.some(
        (person) =>
          // By key, whatever its profile says.
          agentUnavailable(session, person.pubkey) ||
          ((person.isAgent ||
            session.profiles.snapshot().get(person.pubkey)?.isAgent) &&
            !controlled.has(person.pubkey)),
      )
    )
      throw new Error(
        "A selected agent is no longer available. Remove it or refresh its details and try again.",
      );
  }
  // A send too old to retry may hold the only full copy of its message, if a
  // draft save failed, while the saved draft may hold a newer edit. Once per
  // send, before it can be edited or released, its own recipients' draft gets
  // everything in both. Until they fit in one draft, the send keeps its part.
  function staleDraft() {
    if (!stale || !pending || readView(scope, STALE_KEPT, "") === pending.id)
      return;
    const { id, people, channel, attachments, draft } = pending;
    const own = draftKeyFor(people, channel);
    const joined = joinDrafts(draft, mentionDraft(readView(scope, own, "")));
    const files = keptFiles(keeping, own);
    const missing = imetaAttachments(attachments).filter(
      ({ url }) => !files.snapshot().some((file) => file.uploaded?.url === url),
    );
    const fits =
      files.snapshot().length + missing.length <= MAX_ATTACHMENT_FILES &&
      mentionDraft(joined).text === joined.text;
    const keep = (text = joined) => {
      for (const upload of missing) files.addUploaded(upload);
      saveDraft(keeping, own, text);
      if (!writeView(scope, STALE_KEPT, id)) throw new Error(DRAFT_NOT_KEPT);
    };
    return { own, people, channel, joined, missing, fits, keep };
  }
  const staleShown = useRef("");
  // biome-ignore lint/correctness/useExhaustiveDependencies: Once each time a draft is shown while a send too old to retry still holds its message.
  useEffect(() => {
    if (!ready || busy) return;
    const kept = staleDraft();
    const shown = `${pending?.id} ${draftKey}`;
    // Not again after a refused Send, which would undo edits made since.
    if (!kept || staleShown.current === shown) return;
    staleShown.current = shown;
    // Shown even if it can't be saved; leaving it or its send then tries again.
    if (kept.own === draftKey) {
      setRestoredDraft(kept.joined);
      setDraftRevision((revision) => revision + 1);
    }
    try {
      if (kept.fits) kept.keep();
    } catch {
      /* The send still holds it. */
    }
  }, [ready, busy, stale, pending?.id, draftKey]);
  // Each draft is kept under its recipients, or its channel, and listed in
  // Drafts & sent, and the page shows the one to whom To holds. A draft
  // written before anyone is chosen is kept under no recipient, and goes to
  // whoever is chosen first, unless they have their own. Choosing someone to
  // message, or to start a new message, shows their draft, or an empty one.
  // Editing To shows the new recipients' draft too, or when they have none,
  // takes the shown draft to them, so a wrong recipient can be replaced.
  // While To is emptied to do that, the draft stays where it is. A new
  // message returns to the draft to nobody yet.
  function change(
    people: Recipient[],
    chosen = false,
    to?: RecipientChannel | undefined,
  ) {
    if (locked || attempt.current) return;
    const emptied = !people.length && !to && !chosen;
    const next = emptied ? draftFor : people;
    const nextChannel = emptied ? draftForChannel : to;
    const key = draftKeyFor(next, nextChannel);
    if (key !== draftKey) {
      try {
        const kept = staleDraft();
        if (kept?.fits) kept.keep();
        if (
          !written(keeping, key) &&
          (!chosen || (!draftFor.length && !draftForChannel))
        )
          moveDraft(keeping, draftKey, key);
      } catch {
        setError(DRAFT_NOT_KEPT);
        return;
      }
      draftEdited(undefined);
      setRestoredDraft(undefined);
      // The composer shows the draft anew; only a later request focuses it,
      // so editing To keeps the caret there.
      setComposerFocus(0);
    }
    setDraftFor(next);
    setDraftForChannel(nextChannel);
    setRecipients(people);
    setChannel(to);
    writeView(scope, "direct-message:recipients", people.map(recipientView));
    writeView(scope, NEW_MESSAGE_DRAFT_FOR, next.map(recipientView));
    writeView(scope, NEW_MESSAGE_CHANNEL, to ? [to] : []);
    writeView(
      scope,
      NEW_MESSAGE_DRAFT_FOR_CHANNEL,
      nextChannel ? [nextChannel] : [],
    );
    setError("");
    setUploadFailed(false);
  }
  // The channel a choice names, once the list has it.
  const intended = intent?.channel
    ? channels.find((item) => item.id === intent.channel)
    : undefined;
  // A cached or still-loading summary may yet settle into a postable channel.
  const intendedSettled =
    !!intended &&
    !intended.metadataPending &&
    !intended.pending &&
    !intended.cached;
  // Opened from a person, a channel, or a draft in Drafts & sent, the page
  // shows the draft to them, as if they were chosen in To. Only a choice
  // newer than the last one taken addresses it, so returning to a visit (Back, reload, closing Settings) keeps the
  // recipients chosen since, and choosing someone again addresses it anew. A
  // message held for delivery, even a failed one, keeps its recipients, so a
  // retry never reaches someone new; one too old to retry does not. A choice
  // made while a send is under way waits for it, so the send keeps its
  // recipients and the choice is not lost.
  // With To already filled, the caret starts in the message.
  // biome-ignore lint/correctness/useExhaustiveDependencies: Each choice addresses the draft once, after its restore and any send under way.
  useEffect(() => {
    if (!ready || !intent || busy || !untaken(scope, intent)) return;
    // A channel not listed yet is waited for, not skipped, until the list is
    // complete. Meanwhile Send is held, so it never reaches whoever the page
    // was addressed to before.
    if (intent.channel && !intendedSettled && !channelsReady) {
      // While it is looked up, To and the message box leave whoever came
      // before: their draft stays theirs, and no later choice can move it.
      if (
        !holding &&
        (recipients.length > 0 || channel || draftFor.length || draftForChannel)
      )
        change([], true);
      return;
    }
    writeView(scope, "direct-message:addressed-at", intent.at);
    if (intent.channel) {
      if (holding) return;
      // A channel that is gone or read-only is no target. To is emptied, so
      // Send waits for an explicit choice; the channel's draft stays under
      // its own key, in Drafts & sent.
      if (!intended || !postableChannel(intended)) {
        change([], true);
        setError(
          `${intended ? `You can’t post in #${intended.name} right now.` : "That channel isn’t available to you."} Its draft is kept in Drafts & sent. Choose a person or channel in To to send.`,
        );
        return;
      }
      change([], true, recipientChannel(intended));
      focusComposer();
      return;
    }
    const to = intent.to.filter((key) => key !== session.viewer);
    // A new message is a choice of nobody yet; only yourself is no choice.
    if (holding || (intent.to.length && !to.length)) return;
    const profiles = session.profiles.snapshot();
    void session.profiles.ensure(to).catch(() => {});
    change(
      to.map((key) => {
        const profile = profiles.get(key);
        return {
          pubkey: key,
          name: profile?.name ?? abbreviatedPublicKey(key) ?? "",
          ...(profile?.isAgent ? { isAgent: true } : {}),
        };
      }),
      true,
    );
    if (to.length) focusComposer();
  }, [
    ready,
    busy,
    intent?.to.join(),
    intent?.channel,
    intent?.at,
    !!intended,
    intendedSettled,
    channelsReady,
  ]);
  async function send(
    draft: MentionDraft,
    files?: AttachmentDraft,
    explicitRecipientIds?: readonly string[],
  ) {
    const content = composerMarkdown(draft);
    if (
      attempt.current ||
      !ready ||
      !addressedTo ||
      resolvingChannel ||
      (!content.trim() && !files?.snapshot().length && !pending) ||
      (!channel && !session.directMessages.available)
    )
      return;
    const controller = new AbortController();
    attempt.current = controller;
    setBusy(
      files?.snapshot().some((file) => !file.uploaded)
        ? "uploading"
        : "sending",
    );
    setError("");
    setUploadFailed(false);
    const key = keyFor(recipients, channel);
    let current: Pending | undefined = pending;
    let preparingFiles = !!files;
    try {
      // Confirmation-only retries must retain the exact durable event.
      const uploaded = files
        ? await files.prepareForSend(controller.signal)
        : [];
      controller.signal.throwIfAborted();
      preparingFiles = false;
      setBusy("sending");
      // Compare the complete published metadata; messages.send still validates
      // every upload against the actual community origin.
      const attachments = attachmentMessage(
        "",
        uploaded,
        uploaded[0]?.url,
      ).tags;
      const record = sendRecord(current?.id);
      if (current && editable(current.id)) validateAgents();
      if (
        current &&
        (refused(record) ||
          current.recipients !== key ||
          JSON.stringify(mentionDraft(restoreChatLinks(current.draft))) !==
            JSON.stringify(mentionDraft(restoreChatLinks(draft))) ||
          (files &&
            JSON.stringify(current.attachments) !==
              JSON.stringify(attachments)))
      ) {
        if (!editable(current.id))
          throw new Error(
            "Retry the earlier message to confirm its delivery before editing.",
          );
        validateAgents();
        if (refused(record)) {
          // Until the new message is queued, its draft is the only copy.
          const kept = staleDraft();
          if (kept && !kept.fits)
            throw new Error(noRoom(kept.people, kept.channel));
          const own = kept?.own === draftKey;
          kept?.keep(own ? savedDraft(draft) : undefined);
          if (own && kept.missing.length) throw new Error(FILES_RETURNED);
          saveDraft(keeping, draftKey, savedDraft(draft));
        }
        await outbox?.dismiss(
          current.id,
          record?.recovery?.key === recoveryKey ? record.recovery : undefined,
        );
        controller.signal.throwIfAborted();
        current = undefined;
        setLegacy(undefined);
        writeView(scope, "direct-message:pending", null);
      }
      if (!current) {
        validateAgents();
        const tagged = draft.recipients.map((person) => person.pubkey);
        // Anyone named outside the destination is a reference, not a mention:
        // someone tagged in a saved draft may have left the channel since.
        const channelMembers = () => {
          const list = session.channels
            .list()
            .channels.find((item) => item.id === channel?.id)?.members;
          // A list without the viewer isn't loaded yet.
          return list?.includes(session.viewer ?? "")
            ? new Set(list)
            : undefined;
        };
        let members = channel
          ? channelMembers()
          : new Set([
              session.viewer,
              ...recipients.map((person) => person.pubkey),
            ]);
        if (channel && members && tagged.some((key) => !members?.has(key))) {
          // The held list can be from before someone rejoined, so only a fresh
          // one takes a mention away. Without it everyone stays a mention,
          // which delivery checks: no notification is dropped on a guess.
          const fresh = await session.channels
            .refreshRoster?.(channel.id, {
              consistency: "strong",
              signal: controller.signal,
            })
            .catch(() => false);
          controller.signal.throwIfAborted();
          members = fresh ? channelMembers() : undefined;
        }
        const mentions = members
          ? tagged.filter((key) => members.has(key))
          : tagged;
        // Names typed with `@.` are references too, unless also tagged.
        const references = [
          ...new Set([
            ...tagged.filter((key) => !mentions.includes(key)),
            ...(draft.quiet ?? [])
              .map((person) => person.pubkey)
              .filter((key) => !mentions.includes(key)),
          ]),
        ];
        // Before a DM is opened, so a refused send leaves nothing behind.
        if (references.length > MAX_QUIET) throw new Error(QUIET_LIMIT);
        let id: string;
        if (channel) {
          // The channel can change while the page is open.
          if (
            !session.channels
              .list()
              .channels.some(
                (item) => item.id === channel.id && postableChannel(item),
              )
          )
            throw new Error(
              "You can no longer post in this channel. Choose another destination.",
            );
          id = channel.id;
        } else {
          onPreparing?.(recipients.map((person) => person.pubkey));
          // The relay picks the DM of these people, which can differ from the
          // one shown, and named agents join it with its history. The message
          // goes where the relay says now: someone may have joined the DM it
          // gave an earlier attempt, so every new message asks again.
          id = await session.directMessages.open(
            recipients.map((person) => person.pubkey),
            controller.signal,
            true,
          );
          controller.signal.throwIfAborted();
          validateAgents();
        }
        const messageId = sendWithOwnerMentions(
          session,
          members
            ? explicitRecipientIds?.filter((key) => members.has(key))
            : explicitRecipientIds,
          () =>
            signMessageTokens(
              [],
              () =>
                session.messages.send(
                  id,
                  content,
                  mentions,
                  uploaded,
                  {
                    key: recoveryKey,
                    value: JSON.stringify({
                      people: recipients.map(recipientView),
                      draft,
                      // Placement files a DM this page starts, never a channel.
                      ...(channel ? { channel } : {}),
                      ...(workspace && !channel ? { workspace } : {}),
                      ...(starred && !channel ? { starred } : {}),
                    }),
                  },
                  references,
                ),
              draftTeams(draft),
            ),
        );
        current = {
          id: messageId,
          channelId: id,
          ...(channel ? { channel } : {}),
          ...(workspace && !channel ? { workspace } : {}),
          ...(starred && !channel ? { starred: true as const } : {}),
          recipients: key,
          draft,
          attachments,
        };
      }
      await session.directMessages.delivered(
        current.id,
        current.channelId,
        controller.signal,
      );
      controller.signal.throwIfAborted();
      if (current.workspace) {
        // Placement can recover through the sidebar without repeating delivery.
        void session.sidebarPreferences
          .assign(current.channelId, current.workspace)
          .catch(() => {});
      } else if (current.starred) {
        void session.sidebarPreferences
          .setStar(current.channelId, true)
          .catch(() => {});
      }
      // Clear disposable views before releasing durable recovery. A failed clear
      // retains the operation for confirmation-only retry, even across unmount.
      clearView(
        scope,
        draftKey,
        `${draftKey}:files`,
        "direct-message:pending",
        "direct-message:recipients",
        NEW_MESSAGE_DRAFT_FOR,
        NEW_MESSAGE_CHANNEL,
        NEW_MESSAGE_DRAFT_FOR_CHANNEL,
      );
      await outbox?.acknowledge(current.id);
      if (controller.signal.aborted) return;
      setLegacy(undefined);
      // The page can stay mounted (Settings open), so never leave the sent
      // message as an editable draft that could be published again.
      retire(current.id);
      onStarted(current.channelId, current.id);
    } catch (reason) {
      if (!controller.signal.aborted && preparingFiles) setUploadFailed(true);
      else if (!controller.signal.aborted)
        setError(
          reason instanceof Error
            ? reason.message
            : "Could not send your message. Try again.",
        );
    } finally {
      if (!controller.signal.aborted) setBusy(undefined);
      if (attempt.current === controller) attempt.current = null;
    }
  }
  const existing = useMemo(() => {
    if (channel || !recipients.length || !session.viewer) return undefined;
    const agents = new Set(
      recipients
        .filter((person) => person.isAgent)
        .map((person) => person.pubkey),
    );
    const members = new Set([
      session.viewer,
      ...recipients.map((person) => person.pubkey),
    ]);
    let match: ChannelSummary | undefined;
    for (const channel of channels) {
      if (
        channel.channelType !== "dm" ||
        channel.archived ||
        channel.cached ||
        channel.readOnly ||
        channel.pending ||
        channel.huddle ||
        !channel.members ||
        !sameDirectMessage(
          channel.members,
          members,
          (key) => agents.has(key) || !!profiles.get(key)?.isAgent,
        )
      )
        continue;
      const activity = channel.lastActivityAt ?? 0;
      const latest = match?.lastActivityAt ?? 0;
      if (
        !match ||
        activity > latest ||
        (activity === latest && channel.id.localeCompare(match.id) < 0)
      )
        match = channel;
    }
    return match;
  }, [channels, channel, recipients, session.viewer, profiles]);
  // Agents named for an existing DM of these people join it, with its history.
  const joining = existing
    ? named.filter((person) => !existing.members?.includes(person.pubkey))
    : [];
  return (
    <section
      className={styles.page}
      aria-label="New message"
      data-attachment-drop-zone
    >
      <RecipientPicker
        session={session}
        scope={scope}
        selected={recipients}
        labels={named}
        disabled={locked}
        onChange={(people) => {
          takeChoice();
          change(people);
        }}
        channelOptions={options}
        channelsOnSearch
        selectedChannel={channel}
        onChannelChange={(picked) => {
          takeChoice();
          change([], false, picked);
        }}
        initiallyOpen={!addressing}
        onComplete={focusComposer}
        onTyped={setTyped}
        onOpenProfile={onOpenProfile}
      />
      <div className={styles.blank} data-new-message-body="">
        {existing ? (
          <ExistingDiscussion
            key={existing.id}
            session={session}
            scope={scope}
            channel={existing}
            extensions={extensions}
            host={host}
            onRecovered={focusComposer}
            onOpen={(messageId, threadRootId, intent) =>
              onOpenThread(existing.id, messageId, threadRootId, intent)
            }
          />
        ) : recipients.length > 0 ? (
          <div className={styles.introduction}>
            <AvatarStack
              animateEntrance
              size="hero-large"
              max={5}
              items={named.map((person) => ({
                id: person.pubkey,
                name: person.name,
                src: avatarMedia(person.picture, session.media),
                shape: person.isAgent ? "squircle" : "circle",
              }))}
            />
          </div>
        ) : null}
      </div>
      <div className={styles.feedback}>
        {joining.length > 0 && (
          <p role="status">
            Sending adds{" "}
            {new Intl.ListFormat(undefined, { type: "conjunction" }).format(
              joining.map((person) => person.name),
            )}{" "}
            to this DM. {joining.length === 1 ? "It" : "They"} can read its
            earlier messages.
          </p>
        )}
        {!addressedTo && !typed && !error && (
          <p role="status">Choose a person or channel in To to send.</p>
        )}
        {resolvingChannel && !error && (
          <p role="status">
            Finding the channel for this draft… To write to someone else
            instead, choose a person or channel in To.
          </p>
        )}
        {busy && (
          <p role="status">
            {busy === "uploading" ? "Uploading files…" : "Sending message…"}
          </p>
        )}
        {uploadFailed && (
          // A failed send also pauses the files queued behind the one that
          // failed, and each chip names its own way out.
          <p role="status">
            A file couldn’t upload. Follow the guidance on each file that shows
            an error, then send again.
          </p>
        )}
        {!channel && !session.directMessages.available && (
          <p role="status">
            Starting direct messages is unavailable on this connection.
          </p>
        )}
        {pending && !failed && !busy && !error && (
          <Button
            type="button"
            onClick={() => pending && void send(pending.draft)}
          >
            Retry send
          </Button>
        )}
        {stale &&
          !busy &&
          pending?.recipients === keyFor(recipients, channel) && (
            <p role="status">{TOO_OLD_TO_RETRY}</p>
          )}
        {error && !(stale && error === record?.error) && (
          <div role="alert">
            <p>{error}</p>
            {pending && !failed && (
              <Button
                type="button"
                disabled={!!busy}
                onClick={() => pending && void send(pending.draft)}
              >
                Retry send
              </Button>
            )}
          </div>
        )}
      </div>
      <DraftMentionRoster.Provider value={roster}>
        <MessageComposer
          evidenceOwner={hostComposerProvenance}
          key={`${ready ? "ready" : "hydrating"}:${draftKey}:${draftRevision}`}
          session={session}
          scope={scope}
          extensions={extensions}
          channelId={draftChannel}
          focusRequest={composerFocus}
          channelName={recipientNames || "new message"}
          label={recipientNames ? `Message ${recipientNames}` : "New message"}
          placeholder={recipientNames ? undefined : ""}
          submission={{
            draftKey,
            attachments: true,
            allowAttachmentOnly: true,
            recoveredDraft: restoredDraft,
            onDraftChange: draftEdited,
            locked,
            disabled:
              !ready ||
              !!busy ||
              !addressedTo ||
              resolvingChannel ||
              typed ||
              (!channel && !session.directMessages.available),
            submit: (
              draft,
              files,
              _addressed,
              _picks,
              _draftPicks,
              _revision,
              explicitRecipientIds,
            ) => void send(draft, files, explicitRecipientIds),
          }}
        />
      </DraftMentionRoster.Provider>
    </section>
  );
}
type Keeping = { session: RelaySession; scope: string; channel: string };
/** A draft's files, which move with it. */
const keptFiles = ({ session, scope, channel }: Keeping, key: string) =>
  attachmentDraft(session, `${scope}:${key}`, channel, true, [
    scope,
    `${key}:files`,
  ]);
/** Whether the draft kept at `key` holds anything written or attached. */
function written(keeping: Keeping, key: string) {
  return hasDraftContent(
    mentionDraft(readView<unknown>(keeping.scope, key, null)),
    keptFiles(keeping, key).snapshot().length,
  );
}
/** Saves `draft` and the files at `key`, or throws unless all of it is kept. */
function saveDraft(keeping: Keeping, key: string, draft: MentionDraft) {
  const { scope } = keeping;
  const files = keptFiles(keeping, key)
    .snapshot()
    .flatMap((file) => (file.uploaded ? [file.uploaded] : []));
  if (
    // Too long to be read back.
    mentionDraft(draft).text !== draft.text ||
    !writeView(scope, key, draft) ||
    (files.length && !writeView(scope, `${key}:files`, files))
  )
    throw new Error(DRAFT_NOT_KEPT);
}
/** Moves the draft at `from` to `to`, which holds none, or leaves both. */
function moveDraft(keeping: Keeping, from: string, to: string) {
  const { scope } = keeping;
  if (from === to) return;
  // Nothing written leaves nothing behind either.
  if (!written(keeping, from)) return void clearView(scope, from);
  if (written(keeping, to)) throw new Error("Another draft is kept there.");
  // Files alone still leave a record, so Drafts & sent lists them.
  if (
    !writeView(
      scope,
      to,
      readView<unknown>(scope, from, null) ?? mentionDraft(""),
    )
  )
    throw new Error("The draft could not be kept.");
  try {
    const moving = keptFiles(keeping, from);
    if (moving.snapshot().length)
      transferAttachmentDraft(moving, keptFiles(keeping, to));
  } catch (reason) {
    clearView(scope, to);
    throw reason;
  }
  clearView(scope, from);
}
const empty: readonly never[] = [];
const emptySnapshot = () => empty;
const noSubscribe = () => () => {};

/** History owns paging and loading; the draft and send journal stay mounted above. */
function ExistingDiscussion({
  session,
  scope,
  channel,
  extensions,
  host,
  onOpen,
  onRecovered,
}: {
  session: RelaySession;
  scope: string;
  channel: ChannelSummary;
  extensions?: ConversationExtensions | undefined;
  host: ConversationHostServices;
  onOpen(messageId: string, threadRootId: string, intent?: "reply"): void;
  onRecovered(): void;
}) {
  const window = useChannelWindow(session.channels, channel.id);
  const retry = useRef<HTMLButtonElement>(null);
  const [recovering, setRecovering] = useState(false);
  const waiting = !window.rows.length && window.status !== "ready";
  useLayoutEffect(() => {
    if (waiting || !recovering) return;
    // Hand off before removing Retry, and only while it still owns focus.
    if (document.activeElement === retry.current) onRecovered();
    setRecovering(false);
  }, [waiting, recovering, onRecovered]);
  if (waiting || recovering)
    return (
      <div
        className={styles.feedback}
        role={window.status === "error" ? "alert" : "status"}
      >
        <p>{window.status === "error" ? window.error : "Loading messages…"}</p>
        {(window.status === "error" || recovering) && (
          <Button
            ref={retry}
            type="button"
            loading={window.status !== "error"}
            onClick={() => {
              setRecovering(true);
              session.channels.ensure(channel.id);
            }}
          >
            Retry messages
          </Button>
        )}
      </div>
    );
  return (
    <ConversationChannel
      session={session}
      scope={scope}
      channel={channel}
      extensions={extensions}
      active={false}
      host={host}
    >
      <ConversationTimeline
        window={window}
        transient
        marksRead={false}
        onOpenThread={onOpen}
      />
    </ConversationChannel>
  );
}
