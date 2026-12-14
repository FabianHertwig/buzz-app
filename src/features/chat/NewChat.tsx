import { useEffect, useRef, useState } from "react";
import { hostComposerProvenance } from "../messages/mention-draft";
import { sendWithOwnerMentions } from "../relay/owner-mentions";
import { startingChatTitle } from "../solo/chat-title";
import { splitPartition } from "../relay/partition";
import { ChatNotStarted } from "../relay/channel-writes";
import { SoloDraftView } from "../solo/SoloPresentation";
import styles from "./NewChat.module.css";
import { DraftSlot } from "../solo/draft-slot";
import { CHAT_LABEL } from "./labels";
import { withLeadingMentions } from "./carry-draft";
import { NameChatDialog } from "./NameChatDialog";
import { SOLO_NAMED_LABEL } from "../solo/labels";
import {
  REPLIES_HERE_LABEL,
  REPLIES_THREAD_LABEL,
  startingReplies,
} from "./replies";
import { rememberStartedAgent, useDefaultAgent } from "../solo/default-agent";
import type { RelaySession } from "../relay/session";
import { readView, writeView } from "../../shared/view-state";
import type { ChannelSummary } from "../relay/contracts";
import { knownAgentPubkeys } from "../agents/known";
import { existingDirectMessage } from "../direct-messages/existing-dm";
import { AlertDialog } from "../../shared/design-system/ui/AlertDialog";
import { Button } from "../../shared/design-system/ui/Button";
import { MessageComposer } from "../messages/MessageComposer";
import { NoRecipientNotice } from "../messages/NoRecipientNotice";
import { reserveChatMentions } from "../messages/mention-admission";
import { composerMarkdown } from "../messages/composer-markdown";
import { draftTokens, signMessageTokens } from "../messages/message-tokens";
import {
  followupDraft,
  mentionDraft,
  type MentionDraft,
  type MentionRecipient,
} from "../messages/mention-draft";
import type { ComposerInputElement } from "../messages/composer-dom";
import {
  attachmentDraft,
  attachmentDraftCount,
  transferAttachmentDraft,
  type AttachmentDraft,
} from "../messages/attachment-draft";
import type { ConversationExtensions } from "../conversation/contracts";
import { usePassThroughUntilDrafted } from "../messages/draft-visit";
import type { PageNavigation } from "../navigation/service";

type NewChatProps = {
  session: RelaySession;
  scope: string;
  visit?: PageNavigation | undefined;
  /** Start with this agent tagged instead of the default one. */
  agent?: string | undefined;
  /** File the started chat in this sidebar workspace. */
  projectId?: string | undefined;
  /** File the started chat in Favorites. */
  starred?: boolean | undefined;
  focusRequest?: number | AbortSignal;
  extensions?: ConversationExtensions | undefined;
  onStarted: (id: string) => void;
  onFailed?: ((id: string, message: string) => void) | undefined;
};

/**
 * A new chat: an empty page with one composer. Its first send creates a
 * plain private channel (no Solo label or rules) with the viewer and
 * everyone the message tags, people and agents alike, then posts the message
 * there. Name, access and other settings stay out of the way: the name is
 * taken from the first message.
 */
export function NewChat(props: NewChatProps) {
  const draftKey = props.projectId
    ? `chat:project:${props.projectId}`
    : props.starred
      ? "chat:starred"
      : "chat";
  const slot = JSON.stringify([props.scope, draftKey]);
  return (
    <DraftSlot key={slot} slot={slot}>
      <NewChatEditor {...props} draftKey={draftKey} />
    </DraftSlot>
  );
}

function NewChatEditor({
  session,
  scope,
  visit,
  agent,
  projectId,
  starred,
  focusRequest = 0,
  extensions,
  onStarted,
  onFailed,
  draftKey,
}: NewChatProps & { draftKey: string }) {
  const composerKey = `${draftKey}:new-draft`;
  const draftEdited = usePassThroughUntilDrafted(
    visit,
    session,
    scope,
    composerKey,
  );
  const defaultAgent = useDefaultAgent(session, scope, agent);
  const available = session.channelWrites.available;
  const [channelId] = useState(() => crypto.randomUUID());
  // Reserved before the composer first renders, so a restored draft's tags
  // are admitted at once; the effect owns and releases it.
  const reservation = useRef<() => void>(undefined);
  reservation.current ??= reserveChatMentions(session, channelId);
  useEffect(() => {
    reservation.current ??= reserveChatMentions(session, channelId);
    const release = reservation.current;
    return () => {
      release();
      reservation.current = undefined;
    };
  }, [session, channelId]);
  const prompt = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!focusRequest) return;
    const input = prompt.current?.querySelector<
      HTMLTextAreaElement | ComposerInputElement
    >('textarea, [contenteditable="true"]');
    input?.focus();
    input?.setSelectionRange(input.value.length, input.value.length);
  }, [focusRequest]);
  const [restored, setRestored] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const submitting = useRef(false);
  /** A send held because these people already have a DM with the viewer. */
  const [fork, setFork] = useState<{
    dm: ChannelSummary;
    people: readonly MentionRecipient[];
    /** The DM already holds a draft, which this one must not replace. */
    occupied: boolean;
    /** Starts the separate chat, with a chosen name or the starting title. */
    send(name?: string): void;
    draft: MentionDraft;
    files: AttachmentDraft;
    /** Agents chosen in the pill but not mentioned in the text. */
    pill: readonly MentionRecipient[];
    /** No agent will answer, so none will name the chat: ask for a name. */
    unnamed: boolean;
  }>();
  /** The name step, after choosing a separate chat that no agent will name. */
  const [naming, setNaming] = useState<{
    initial: string;
    create(name: string): void;
    /** Why the last create failed, as the page's error line would say. */
    failed?: string | boolean | undefined;
  }>();
  const openDm = useRef<HTMLButtonElement>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  async function start(
    draft: MentionDraft,
    files: AttachmentDraft,
    addressed?: readonly MentionRecipient[],
    explicitRecipientIds?: readonly string[],
    separate = false,
    chosenName?: string,
  ) {
    const text = composerMarkdown(draft);
    if (submitting.current || !text.trim() || !available) return;
    // Exactly the people of an existing DM ask first, agents or not: a DM is
    // its people, so a chat of them is a separate, deliberate thing.
    if (!separate && session.viewer) {
      const people = addressed ?? mentionDraft(draft).recipients;
      const agents = knownAgentPubkeys(
        session.profiles.snapshot(),
        session.agentChoices.snapshot(),
      );
      const others = [
        ...new Map(
          people
            .filter((item) => item.pubkey !== session.viewer)
            .map((item) => [item.pubkey, item]),
        ).values(),
      ];
      const isAgent = (item: MentionRecipient) =>
        !!item.agent || agents.has(item.pubkey);
      const humans = others.filter((item) => !isAgent(item));
      const dm =
        humans.length > 0 &&
        existingDirectMessage(
          session.channels.list().channels,
          session.viewer,
          humans.map((item) => item.pubkey),
          (key) => agents.has(key),
        );
      if (dm) {
        const held = readView<MentionDraft | string | null>(
          scope,
          `draft:${dm.id}`,
          null,
        );
        const inText = new Set(
          mentionDraft(draft).recipients.map((item) => item.pubkey),
        );
        const addressedAgents = others.filter(isAgent);
        setFork({
          dm,
          people: humans,
          occupied:
            !!(typeof held === "string" ? held : held?.text)?.trim() ||
            attachmentDraftCount(session, `${scope}:draft:${dm.id}`) > 0,
          send: (name?: string) =>
            void start(
              draft,
              files,
              addressed,
              explicitRecipientIds,
              true,
              name,
            ),
          draft,
          files,
          pill: addressedAgents.filter((item) => !inText.has(item.pubkey)),
          unnamed: !addressedAgents.length,
        });
        return;
      }
    }
    submitting.current = true;
    setBusy(true);
    setError(undefined);
    // Everyone tagged joins: people and agents alike.
    const tagged = addressed ?? mentionDraft(draft).recipients;
    const members = [...new Set(tagged.map((item) => item.pubkey))];
    // Agents answer in threads when people are in it from the start.
    const known = knownAgentPubkeys(
      session.profiles.snapshot(),
      session.agentChoices.snapshot(),
    );
    const replies = startingReplies(
      tagged.filter(
        (item) =>
          item.pubkey !== session.viewer &&
          !item.agent &&
          !known.has(item.pubkey),
      ).length,
    );
    // The next new chat starts with the agent this one did.
    const startedWith = tagged.find(
      (item) => item.agent || item.pubkey === defaultAgent?.pubkey,
    )?.pubkey;
    const name =
      chosenName ??
      startingChatTitle(draft, splitPartition(scope)?.communityOrigin);
    try {
      // Finish uploads before anything is created, so a failed file blocks
      // the start instead of leaving an empty chat behind.
      const uploaded = await files.prepareForSend(new AbortController().signal);
      if (!mounted.current) return;
      if (projectId)
        void session.sidebarPreferences
          .assign(channelId, projectId)
          .catch((reason) =>
            console.warn("New chat could not join its workspace", reason),
          );
      if (starred)
        void session.sidebarPreferences
          .setStar(channelId, true)
          .catch((reason) =>
            console.warn("New chat could not join Favorites", reason),
          );
      const { ready } = session.channelWrites.start(
        channelId,
        name,
        members,
        undefined,
        false,
        undefined,
        {
          solo: false,
          labels: [
            CHAT_LABEL,
            replies === "thread" ? REPLIES_THREAD_LABEL : REPLIES_HERE_LABEL,
            // A name the person typed is chosen, never replaced automatically.
            ...(chosenName ? [SOLO_NAMED_LABEL] : []),
          ],
        },
      );
      if (startedWith) {
        const at = Date.now();
        void ready.then(
          () => rememberStartedAgent(scope, startedWith, at),
          () => {},
        );
      }
      void ready.catch(() => {});
      try {
        signMessageTokens(draftTokens(draft), () =>
          sendWithOwnerMentions(
            session,
            explicitRecipientIds?.filter((id) => members.includes(id)),
            () =>
              session.messages.send(
                channelId,
                text,
                members,
                ...(uploaded.length ? [uploaded] : []),
              ),
          ),
        );
        files.clear();
        writeView(scope, `draft:${channelId}`, followupDraft([]));
      } catch (reason) {
        // The chat still starts; its own composer keeps the message to send.
        console.warn("New chat's first message waits in its chat", reason);
        writeView(scope, `draft:${channelId}`, draft);
        transferAttachmentDraft(
          files,
          attachmentDraft(
            session,
            `${scope}:draft:${channelId}`,
            channelId,
            false,
            [scope, `draft:${channelId}:files`],
          ),
        );
      }
      writeView(scope, composerKey, "");
      writeView(scope, `${composerKey}:agents`, null);
      draftEdited(undefined);
      if (mounted.current) {
        setFork(undefined);
        setNaming(undefined);
        onStarted(channelId);
      }
      // A create the relay refused made no chat: give the message back.
      void ready.catch((reason: unknown) => {
        if (!(reason instanceof ChatNotStarted)) return;
        writeView(scope, `draft:${channelId}`, null);
        const returned = writeView(scope, composerKey, draft);
        if (returned && mounted.current) setRestored((count) => count + 1);
        onFailed?.(
          channelId,
          `Couldn't start "${name}": ${reason.message}${
            returned
              ? " Your message is back in New chat."
              : " Your message could not be restored."
          }`,
        );
      });
    } catch (reason) {
      if (mounted.current) {
        setFork(undefined);
        // The name step shows its own failure and stays open to retry.
        if (chosenName !== undefined)
          setNaming(
            (step) =>
              step && {
                ...step,
                failed: reason instanceof Error ? reason.message : true,
              },
          );
        else
          setError(reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      submitting.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  /** Opens the DM with this draft in its composer, unsent. A DM that already
   * holds a draft keeps it, and this one stays here. */
  function openExistingDm() {
    if (!fork) return;
    const { dm, files, occupied } = fork;
    // The pill's agents lead the draft as mentions: a DM has no pill.
    const draft = withLeadingMentions(fork.draft, fork.pill);
    if (!occupied) {
      const target = attachmentDraft(
        session,
        `${scope}:draft:${dm.id}`,
        dm.id,
        false,
        [scope, `draft:${dm.id}:files`],
      );
      try {
        if (files.snapshot().length) transferAttachmentDraft(files, target);
        writeView(scope, `draft:${dm.id}`, draft);
        writeView(scope, composerKey, "");
        writeView(scope, `${composerKey}:agents`, null);
        draftEdited(undefined);
      } catch (reason) {
        // Files still uploading couldn't move: keep everything here.
        console.warn("New chat's draft stays in New chat", reason);
      }
    }
    setFork(undefined);
    onStarted(dm.id);
  }
  /** "Start a new chat": a chat no agent will name asks for a name first. */
  function startSeparate() {
    if (!fork) return;
    if (!fork.unnamed) return fork.send();
    const { draft, send } = fork;
    setFork(undefined);
    setNaming({
      initial: startingChatTitle(draft, splitPartition(scope)?.communityOrigin),
      failed: undefined,
      create: send,
    });
  }
  const composerInput = () =>
    prompt.current?.querySelector<HTMLElement>(
      'textarea, [contenteditable="true"]',
    ) ?? null;
  const forkNames = fork?.people.map((item) => item.name) ?? [];
  const forkTitle =
    forkNames.length === 1
      ? `You already have a DM with ${forkNames[0]}`
      : forkNames.length <= 3
        ? `You already have a DM with ${forkNames.slice(0, -1).join(", ")} and ${forkNames.at(-1)}`
        : "You already have a DM with these people";

  return (
    <SoloDraftView
      placement="center"
      header={<h2 className="sr-only">New chat</h2>}
    >
      <div data-new-chat-start="" className={styles.start}>
        <div data-new-chat-prompt="" ref={prompt}>
          <MessageComposer
            evidenceOwner={hostComposerProvenance}
            key={restored}
            chatPresentation
            session={session}
            extensions={extensions}
            scope={scope}
            channelId={channelId}
            channelName="this chat"
            label="Start a chat"
            inviteAgents
            textTagsOnly
            untaggedNotice={
              <div className={styles.noticeAnchor}>
                <NoRecipientNotice />
              </div>
            }
            defaultMention={defaultAgent}
            submission={{
              draftKey: composerKey,
              locked: busy,
              disabled: busy || !available,
              attachments: true,
              onDraftChange: draftEdited,
              submit: (
                draft,
                files,
                addressed,
                _picks,
                _draftPicks,
                _revision,
                explicitRecipientIds,
              ) => {
                void start(draft, files, addressed, explicitRecipientIds);
              },
            }}
          />
        </div>
        {!available && (
          <p
            role="status"
            className={`${styles.note} text-body-sm text-subtle`}
          >
            Chat creation is unavailable right now. Your draft is saved.
          </p>
        )}
        {error && (
          <p role="alert" className={`${styles.note} text-body-sm text-danger`}>
            {error}
          </p>
        )}
        {fork && (
          <AlertDialog
            title={forkTitle}
            description={
              fork.occupied
                ? "The DM already has a draft, so this one stays here. Or start a separate chat."
                : "Open it and your draft comes with you, unsent. Or start a separate chat."
            }
            pending={busy}
            initialFocus={openDm}
            onClose={() => setFork(undefined)}
            actions={
              <>
                <Button disabled={busy} onClick={startSeparate}>
                  Start a new chat
                </Button>
                <Button
                  ref={openDm}
                  variant="primary"
                  disabled={busy}
                  onClick={openExistingDm}
                >
                  Open DM
                </Button>
              </>
            }
          />
        )}
        {naming && (
          <NameChatDialog
            initialName={naming.initial}
            pending={busy}
            error={naming.failed ?? false}
            finalFocus={composerInput}
            onCreate={(name) => {
              setNaming((step) => step && { ...step, failed: undefined });
              naming.create(name);
            }}
            onClose={() => setNaming(undefined)}
          />
        )}
      </div>
    </SoloDraftView>
  );
}
