import { hostComposerProvenance } from "../messages/mention-draft";
import { sendWithOwnerMentions } from "../relay/owner-mentions";
import { AvatarStack } from "../../shared/design-system/ui/AvatarStack";
import { agentUnavailable } from "../agents/choices";
import { avatarMedia } from "../../shared/avatar-source";
import { useChannelWindow } from "../relay/react";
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
import {
  attachmentMessage,
  imetaAttachments,
  type UploadedAttachment,
} from "../relay/attachments";
import {
  pastRelayAgeLimit,
  type Outbox,
  type OutgoingEvent,
} from "../relay/outbox";
import type { RelaySession } from "../relay/session";
import type { ConversationExtensions } from "../conversation/contracts";
import { DraftMentionRoster } from "../messages/draft-mention-roster";
import { reserveDirectMessageMentions } from "../messages/mention-admission";
import {
  attachmentDraft,
  clearAttachmentDraft,
  forgetAttachmentDraft,
  subscribeAttachmentDraftCounts,
  transferAttachmentDraft,
  MAX_ATTACHMENT_FILES,
  type AttachmentDraft,
} from "../messages/attachment-draft";
import { MessageComposer } from "../messages/MessageComposer";
import { TOO_OLD_TO_RETRY } from "../messages/delivery";
import { NEW_MESSAGE_RECOVERY, refusedNewMessage } from "./refused-new-message";
import {
  hasDraftContent,
  mentionDraft,
  type MentionDraft,
} from "../messages/mention-draft";
import {
  NEW_MESSAGE_DRAFT,
  NEW_MESSAGE_DRAFT_FOR,
  clearView,
  newMessageDraftKeyFor,
  readView,
  writeView,
} from "../../shared/view-state";
import type { MessageIntent } from "../channel-navigation/routes";
import { Button } from "../../shared/design-system/ui/Button";
import {
  useVerifiedNames,
  withVerifiedNames,
} from "../profiles/useVerifiedNames";
import { abbreviatedPublicKey } from "../../shared/identity/public-key";
import { RecipientPicker } from "./RecipientPicker";
import { recipientView, type Recipient } from "./usePeople";
import { usePassThroughUntilDrafted } from "../messages/draft-visit";
import type { PageNavigation } from "../navigation/service";
import styles from "./NewMessage.module.css";

/** Where the draft to `people` is kept, shown or not. A draft to nobody yet,
 * which only earlier builds saved, keeps the page's former single key. */
const draftKeyFor = ([first, ...rest]: readonly Recipient[]) =>
  first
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
  recipients: string;
  draft: MentionDraft;
  attachments: readonly (readonly string[])[];
};
const keyFor = (people: readonly Recipient[]) =>
  people
    .map((person) => person.pubkey)
    .sort()
    .join(":");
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
function savedLegacy(scope: string, viewer?: string) {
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

function recovered(operations: readonly OutgoingEvent[], viewer?: string) {
  const item = operations.find(
    (item) => item.recovery?.key === NEW_MESSAGE_RECOVERY,
  );
  if (!item?.recovery) return undefined;
  const value = JSON.parse(item.recovery.value);
  const people = validRecipients(value.people, viewer);
  const channelId = item.event.tags.find(([name]) => name === "h")?.[1];
  if (item.event.kind !== 9 || !channelId || !people.length)
    throw new Error("The saved new message could not be restored.");
  return {
    id: item.event.id,
    channelId,
    ...(typeof value.workspace === "string" &&
    value.workspace.trim() &&
    value.workspace.length <= 256
      ? { workspace: value.workspace }
      : value.starred === true
        ? { starred: true as const }
        : {}),
    recipients: keyFor(people),
    draft: mentionDraft(value.draft),
    attachments: item.event.tags.filter(([name]) => name === "imeta"),
    people,
  };
}

/** Recipient-first conversation that can open directly or send through the durable outbox. */
export function NewMessage({
  session,
  scope,
  extensions,
  channels,
  onPreparing,
  host,
  onOpenThread,
  onStarted,
  visit,
  intent,
  workspace,
  starred,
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
  host: ConversationHostServices;
  onPreparing?(pubkeys: readonly string[]): void;
  onOpenThread(
    channelId: string,
    messageId: string,
    threadRootId: string,
    intent?: "reply",
  ): void;
  onStarted(channelId: string, messageId: string): void;
}) {
  // A message held for delivery or retry stays a Back stop even when its
  // draft view is gone or it carries only attachments.
  const held = useRef(false);
  const holds = useCallback(() => held.current, []);
  const [recipients, setRecipients] = useState(() =>
    savedRecipients(scope, session.viewer),
  );
  // Whom the shown draft is for, which names where it is kept: its To, or
  // while To is emptied to replace someone, the recipients it last had.
  const [draftFor, setDraftFor] = useState(() =>
    recipients.length
      ? recipients
      : validRecipients(
          readView<unknown>(scope, NEW_MESSAGE_DRAFT_FOR, []),
          session.viewer,
        ),
  );
  const draftKey = draftKeyFor(draftFor);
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
  const recipientNames = named.map((person) => person.name).join(", ");
  const roster = useMemo(() => ({ recipients }), [recipients]);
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
  // The held send became the draft it came from.
  const [released, setReleased] = useState(false);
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
  const failed =
    pending && session.directMessages.delivery(pending.id) === "failed";
  const locked = !ready || !!busy || (!!pending && !failed);
  const keeping = { session, scope, channel: draftChannel };
  // One release per send for this page, which restore and Retry both await.
  // A failed one is forgotten, so a later Retry can release it.
  const releasing = useRef<{ id: string; work: Promise<void> }>(undefined);
  const releaseOnce = useCallback(
    (
      outbox: Outbox,
      item: OutgoingEvent,
      saved: Parameters<typeof release>[3],
    ) => {
      if (releasing.current?.id === item.event.id)
        return releasing.current.work;
      const work = release(
        { session, scope, channel: draftChannel },
        outbox,
        item,
        saved,
      ).then(
        (removed) => {
          if (!removed) return;
          setReleased(true);
          // The composer read the held send once; show the draft that won.
          if (draftKeyFor(saved.people) === shownKey.current) {
            setRestoredDraft(undefined);
            setDraftRevision((revision) => revision + 1);
          }
        },
        (reason) => {
          if (releasing.current?.work === work) releasing.current = undefined;
          throw reason;
        },
      );
      releasing.current = { id: item.event.id, work };
      return work;
    },
    [session, scope, draftChannel],
  );
  // Attaching saves no text, so files alone get a record of their own, or
  // Drafts & sent would not list the draft.
  const addressed = draftFor.length > 0;
  useEffect(() => {
    if (!addressed) return;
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
  }, [session, scope, draftChannel, draftKey, addressed]);
  // Once per sent message: this page and another mount can both see it
  // acknowledged, and a second pass would clear the draft that returned.
  const retired = useRef<string | undefined>(undefined);
  // The completion that acknowledges a send clears its own draft and files,
  // so retiring it only resets the page.
  const retire = useCallback(
    (id: string) => {
      if (retired.current === id) return;
      retired.current = id;
      retiring.current = undefined;
      draftEdited(undefined);
      setRecipients([]);
      setDraftFor([]);
      // The page opens on a new message, never on the one sent.
      setRestoredDraft(undefined);
      setDraftRevision((revision) => revision + 1);
    },
    [draftEdited],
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
        const legacyFor = savedRecipients(scope, session.viewer);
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
        let saved =
          recovered(outbox?.snapshot() ?? [], session.viewer) ??
          initialLegacy.current;
        const held = () =>
          outbox?.snapshot().find((item) => item.event.id === saved?.id);
        // Past the relay's age limit a retry only reads the send back, so
        // one fresh attempt settles whether it was delivered; a refusal saved
        // earlier is never taken on trust.
        const item = held();
        // A lookup an earlier visit started may still be running, or have
        // finished: it is joined rather than left to hold the page.
        if (
          saved &&
          outbox &&
          item &&
          item.delivery !== "failed" &&
          pastRelayAgeLimit(item.event)
        ) {
          const sent = saved;
          const confirming = new AbortController();
          attempt.current = confirming;
          try {
            await session.directMessages.delivered(
              sent.id,
              sent.channelId,
              confirming.signal,
            );
            await finish(
              { session, scope, channel: draftChannel },
              sent,
              draftKeyFor(sent.people),
              true,
            );
            saved = undefined;
            // The page opens on a new message, never on the one delivered.
            setRecipients([]);
            setDraftFor([]);
          } catch {
            // Refused as too old and not found, it can never be confirmed or
            // sent, so it never holds the page; unanswered, it stays held.
            const refused = held();
            if (refused && refusedNewMessage(refused))
              await releaseOnce(outbox, refused, sent).catch(() => {});
            if (active) saved = recovered(outbox.snapshot(), session.viewer);
          } finally {
            if (attempt.current === confirming) attempt.current = null;
          }
          if (!active) return;
        }
        if (saved) {
          const editable =
            session.directMessages.delivery(saved.id) === "failed";
          const people = editable
            ? validRecipients(
                readView(scope, "direct-message:recipients", saved.people),
                session.viewer,
              )
            : saved.people;
          const owner = people.length
            ? people
            : validRecipients(
                readView(scope, NEW_MESSAGE_DRAFT_FOR, saved.people),
                session.viewer,
              );
          setRecipients(people);
          setDraftFor(owner);
          // Only the send's own recipients fall back to its text.
          setRestoredDraft(
            editable
              ? mentionDraft(
                  readView(
                    scope,
                    draftKeyFor(owner),
                    keyFor(owner) === saved.recipients ? saved.draft : null,
                  ),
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
  }, [outbox, session, scope, draftChannel, releaseOnce]);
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
  // Each draft is kept under its recipients, listed in Drafts & sent, and the
  // page shows the one to the people in To. Choosing someone to message, or
  // to start a new message, shows their draft, or an empty one. Editing To
  // shows the new recipients' draft too, or when they have none, takes the
  // shown draft to them, so a wrong recipient can be replaced. While To is
  // emptied to do that, the draft stays where it is. A draft to nobody yet,
  // which only earlier builds kept, goes to whoever is chosen first unless
  // they have their own, and otherwise returns with a new message.
  function change(people: Recipient[], chosen = false) {
    if (locked || attempt.current) return;
    const next = people.length || chosen ? people : draftFor;
    const to = draftKeyFor(next);
    if (to !== draftKey) {
      try {
        if (!written(keeping, to) && (!chosen || !draftFor.length))
          moveDraft(keeping, draftKey, to);
      } catch {
        setError("Your draft couldn’t be kept for its recipients. Try again.");
        return;
      }
      draftEdited(undefined);
      setRestoredDraft(undefined);
      // The composer shows the draft anew; only a later request focuses it,
      // so editing To keeps the caret there.
      setComposerFocus(0);
    }
    setDraftFor(next);
    setRecipients(people);
    writeView(scope, "direct-message:recipients", people.map(recipientView));
    writeView(scope, NEW_MESSAGE_DRAFT_FOR, next.map(recipientView));
    setError("");
    setReleased(false);
    setUploadFailed(false);
  }
  // Opened from a person, or a draft in Drafts & sent, the page shows the
  // draft to those people, as if they were chosen in To. Only a choice newer than the last one taken addresses
  // it, so returning to a visit (Back, reload, closing Settings) keeps the
  // recipients chosen since, and choosing someone again addresses it anew. A
  // message held for delivery keeps its recipients, so a retry never reaches
  // someone new; a failed one, which Send replaces, does not. A choice made
  // while a send is under way waits for it, so the send keeps its recipients
  // and the choice is not lost.
  // With To already filled, the caret starts in the message.
  // biome-ignore lint/correctness/useExhaustiveDependencies: Each choice addresses the draft once, after its restore and any send under way.
  useEffect(() => {
    if (!ready || !intent || busy || !untaken(scope, intent)) return;
    writeView(scope, "direct-message:addressed-at", intent.at);
    const to = intent.to.filter((key) => key !== session.viewer);
    // A new message is a choice of nobody yet; only yourself is no choice.
    if ((pending && !failed) || (intent.to.length && !to.length)) return;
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
  }, [ready, busy, intent?.to.join(), intent?.at]);
  async function send(
    draft: MentionDraft,
    files?: AttachmentDraft,
    explicitRecipientIds?: readonly string[],
  ) {
    const content = composerMarkdown(draft);
    if (
      attempt.current ||
      !ready ||
      !recipients.length ||
      (!content.trim() && !files?.snapshot().length && !pending) ||
      !session.directMessages.available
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
    setReleased(false);
    setUploadFailed(false);
    const key = keyFor(recipients);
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
      if (current && session.directMessages.delivery(current.id) === "failed")
        validateAgents();
      if (
        current &&
        (current.recipients !== key ||
          JSON.stringify(mentionDraft(restoreChatLinks(current.draft))) !==
            JSON.stringify(mentionDraft(restoreChatLinks(draft))) ||
          (files &&
            JSON.stringify(current.attachments) !==
              JSON.stringify(attachments)))
      ) {
        if (session.directMessages.delivery(current.id) !== "failed")
          throw new Error(
            "Retry the earlier message to confirm its delivery before editing.",
          );
        validateAgents();
        await outbox?.dismiss(current.id);
        controller.signal.throwIfAborted();
        current = undefined;
        setLegacy(undefined);
        writeView(scope, "direct-message:pending", null);
      }
      if (!current) {
        validateAgents();
        onPreparing?.(recipients.map((person) => person.pubkey));
        // The relay picks the DM of these people, which can differ from the
        // one shown, and named agents join it with its history. The message
        // goes where the relay says now: someone may have joined the DM it
        // gave an earlier attempt, so every new message asks again.
        const id = await session.directMessages.open(
          recipients.map((person) => person.pubkey),
          controller.signal,
          true,
        );
        controller.signal.throwIfAborted();
        validateAgents();
        // Anyone named outside the DM is a reference, as in a DM.
        const members = new Set([
          session.viewer,
          ...recipients.map((person) => person.pubkey),
        ]);
        const tagged = draft.recipients.map((person) => person.pubkey);
        const mentions = tagged.filter((key) => members.has(key));
        const messageId = sendWithOwnerMentions(
          session,
          explicitRecipientIds?.filter((key) => members.has(key)),
          () =>
            session.messages.send(
              id,
              content,
              mentions,
              uploaded,
              {
                key: NEW_MESSAGE_RECOVERY,
                value: JSON.stringify({
                  people: recipients.map(recipientView),
                  draft,
                  ...(workspace ? { workspace } : {}),
                  ...(starred ? { starred } : {}),
                }),
              },
              tagged.filter((key) => !members.has(key)),
            ),
        );
        current = {
          id: messageId,
          channelId: id,
          ...(workspace ? { workspace } : {}),
          ...(starred ? { starred: true as const } : {}),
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
      // A Retry that only confirms the held send keeps edits made since.
      await finish(keeping, current, draftKey, current.id === pending?.id);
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
      // This Retry's read-back refused it as too old and not found.
      const refused = outbox
        ?.snapshot()
        .find((item) => item.event.id === pending?.id);
      if (outbox && pending && refused && refusedNewMessage(refused))
        void releaseOnce(outbox, refused, pending).then(
          () => setError(""),
          () => {},
        );
    } finally {
      if (!controller.signal.aborted) setBusy(undefined);
      if (attempt.current === controller) attempt.current = null;
    }
  }
  const existing = useMemo(() => {
    if (!recipients.length || !session.viewer) return undefined;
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
  }, [channels, recipients, session.viewer, profiles]);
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
        onChange={change}
        initiallyOpen={!addressing}
        onComplete={focusComposer}
        onTyped={setTyped}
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
        {released && !busy && !error && <p role="status">{TOO_OLD_TO_RETRY}</p>}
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
        {!session.directMessages.available && (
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
        {error && (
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
          disabled={!recipients.length}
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
              !recipients.length ||
              typed ||
              !session.directMessages.available,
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
/** Completes a delivered send: files its DM, clears its draft views, then
 * releases its durable recovery. A failed clear retains the operation for
 * confirmation-only retry, even across unmount. */
async function finish(
  keeping: Keeping,
  current: Pending,
  draftKey: string,
  /** Keep a draft edited since the send, which a confirmation may find. */
  onlyAsSent = false,
) {
  const { session, scope } = keeping;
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
  // Edited: other text, or files in this session, uploaded or not, that
  // are not the send's.
  // Saved files count too: another window may have replaced them, and then
  // its selection replaces this session's copy.
  const files = keptFiles(keeping, draftKey);
  const sent = imetaAttachments(current.attachments);
  const saved = readView<unknown>(scope, `${draftKey}:files`, []);
  const live = sameFiles(files.snapshot(), sent);
  const replaced = savedChoice(saved, sent) === "other";
  const edited =
    onlyAsSent &&
    (!sameDraft(
      mentionDraft(readView<unknown>(scope, draftKey, null)),
      current.draft,
    ) ||
      !live ||
      replaced);
  if (edited && live && replaced) adoptSaved(keeping, draftKey);
  // Its files leave this session with their saved copy, before the
  // acknowledgement, so a failed one leaves neither to return.
  if (!edited) {
    clearAttachmentDraft(session, `${scope}:${draftKey}`);
    clearView(scope, draftKey, `${draftKey}:files`);
  }
  clearView(
    scope,
    "direct-message:pending",
    "direct-message:recipients",
    NEW_MESSAGE_DRAFT_FOR,
  );
  await session.outbox?.acknowledge(current.id);
}
/** Each upload once, by address, as a draft holds them. */
const distinct = (uploads: readonly UploadedAttachment[]) => [
  ...new Map(uploads.map((upload) => [upload.url, upload])).values(),
];
/** Whether a draft's files are exactly the uploads of `sent`, in order,
 * repeats included, with the same published names. A file still uploading
 * or failed is not. */
function sameFiles(
  files: readonly { uploaded?: UploadedAttachment | undefined }[],
  sent: readonly UploadedAttachment[],
) {
  return (
    files.length === sent.length &&
    files.every(
      ({ uploaded }, index) =>
        uploaded?.url === sent[index]?.url &&
        uploaded?.name === sent[index]?.name,
    )
  );
}
/** Saved files as a draft's files, for `sameFiles`. */
const savedFiles = (saved: unknown) =>
  (Array.isArray(saved) ? saved : []).map((uploaded) => ({
    uploaded: uploaded as UploadedAttachment,
  }));
/** How saved files relate to a send's: its own, some of its own that a
 * failed save left (or none), or another selection, which another window
 * saved. */
function savedChoice(saved: unknown, sent: readonly UploadedAttachment[]) {
  const files = savedFiles(saved);
  if (sameFiles(files, sent) || sameFiles(files, distinct(sent))) return "same";
  // The send's own by address and published name; a renamed one is not.
  const own = new Set(sent.map((file) => `${file.url}\n${file.name}`));
  return files.every(({ uploaded }) =>
    own.has(`${uploaded?.url}\n${uploaded?.name}`),
  )
    ? "partial"
    : "other";
}
/** Drops this session's copy of the files at `key` for the selection
 * another window saved there, so the next Send uses that selection. */
function adoptSaved({ session, scope }: Keeping, key: string) {
  forgetAttachmentDraft(session, `${scope}:${key}`);
}
/** Whether two drafts say the same, chat links included. */
const sameDraft = (a: MentionDraft, b: MentionDraft) =>
  JSON.stringify(mentionDraft(restoreChatLinks(a))) ===
  JSON.stringify(mentionDraft(restoreChatLinks(b)));
/** Releases a refused send: under the outbox's lock, once the stored entry
 * is verified as still this refused send, keeps it as the draft to its
 * recipients and removes it as its owner. Removal never unsends it: the
 * relay has no copy to undo. When removal fails, a draft it wrote is undone
 * unless it has changed since. False when another window already removed
 * the entry. */
async function release(
  keeping: Keeping,
  outbox: Outbox,
  item: OutgoingEvent,
  saved: Pick<Pending, "draft" | "attachments"> & { people: Recipient[] },
) {
  const { recovery } = item;
  if (!recovery) throw new Error("The message has no recovery to release.");
  const own = draftKeyFor(saved.people);
  let removed = false;
  let kept: Kept | undefined;
  try {
    await outbox.dismiss(item.event.id, recovery, (stored) => {
      if (!refusedNewMessage(stored))
        throw new Error("The message changed in another window.");
      removed = true;
      kept = keepDraft(keeping, own, saved);
    });
  } catch (reason) {
    if (kept) undoKept(keeping, own, kept);
    throw reason;
  }
  return removed;
}
/** What a release wrote at a draft: its text as stored, and its files as
 * stored with what was saved before and whether it added them. */
type Kept = {
  text?: string;
  files?: { written: string; before: unknown; added: boolean };
};
/** Undoes what a release wrote that has not changed since. */
function undoKept({ scope, session }: Keeping, own: string, kept: Kept) {
  const now = (key: string) =>
    JSON.stringify(readView<unknown>(scope, key, null));
  if (kept.text !== undefined && now(own) === kept.text) clearView(scope, own);
  const { files } = kept;
  if (files && now(`${own}:files`) === files.written) {
    if (files.added) clearAttachmentDraft(session, `${scope}:${own}`);
    if (files.before === null) clearView(scope, `${own}:files`);
    else writeView(scope, `${own}:files`, files.before);
    // The empty record kept for files alone goes with them.
    if (
      files.added &&
      !hasDraftContent(mentionDraft(readView<unknown>(scope, own, null)))
    )
      clearView(scope, own);
  }
}
/** Makes `saved` the draft at `own` with its files, unless these people have
 * a draft that differs from it, and says what it wrote. Text, or files in
 * this session, uploaded or not, that differ from the send are an edit and
 * stay as they are. The send's files are saved even when the session
 * already holds them, since a failed save keeps them only in memory. Files
 * this session cannot attach are left out, so the text is kept alone; files
 * it can attach must be saved, or it throws and the outbox stays their one
 * durable copy. A failure undoes what it wrote. */
function keepDraft(
  keeping: Keeping,
  own: string,
  saved: Pick<Pending, "draft" | "attachments">,
) {
  const { scope, session } = keeping;
  const text = mentionDraft(readView<unknown>(scope, own, null));
  const store = keptFiles(keeping, own);
  const live = store.snapshot();
  const uploads = imetaAttachments(saved.attachments);
  // Saved before anything here adds to them; another window may have
  // replaced them.
  const before = readView<unknown>(scope, `${own}:files`, null);
  const replaced = savedChoice(before, uploads) === "other";
  // Uploaded files that are some of the send's own are what a partly failed
  // save restored, not a choice, so the rest are added back.
  const partial =
    live.length > 0 &&
    live.every((file) => file.uploaded) &&
    savedChoice(
      live.map((file) => file.uploaded),
      uploads,
    ) !== "other";
  if (
    (hasDraftContent(text) && !sameDraft(text, saved.draft)) ||
    (live.length > 0 && !partial) ||
    replaced
  ) {
    // This session's copy of the send loses to the selection saved since.
    if (replaced && sameFiles(live, uploads)) adoptSaved(keeping, own);
    return undefined;
  }
  const kept: Kept = {};
  const added = !sameFiles(live, uploads);
  try {
    if (
      session.attachments &&
      uploads.length &&
      uploads.length <= MAX_ATTACHMENT_FILES
    ) {
      if (added) for (const upload of uploads) store.addUploaded(upload);
      const unique = distinct(uploads);
      if (
        JSON.stringify(readView<unknown>(scope, `${own}:files`, null)) !==
        JSON.stringify(unique)
      ) {
        if (!writeView(scope, `${own}:files`, unique))
          throw new Error("The draft's files could not be kept.");
      }
      // Adding saves them too, so a change from `before` is this release's.
      const written = JSON.stringify(
        readView<unknown>(scope, `${own}:files`, null),
      );
      if (written !== JSON.stringify(before))
        kept.files = { written, before, added };
    }
    if (!hasDraftContent(text)) {
      if (!writeView(scope, own, saved.draft))
        throw new Error("The draft could not be kept.");
      kept.text = JSON.stringify(readView<unknown>(scope, own, null));
    }
  } catch (reason) {
    // Files added but not saved are dropped with the record kept for them.
    if (added && !kept.files && store.snapshot().length) {
      clearAttachmentDraft(session, `${scope}:${own}`);
      if (!hasDraftContent(mentionDraft(readView<unknown>(scope, own, null))))
        clearView(scope, own);
    }
    undoKept(keeping, own, kept);
    throw reason;
  }
  return kept.files || kept.text !== undefined ? kept : undefined;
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
