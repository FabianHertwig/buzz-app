import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { hostComposerProvenance } from "../messages/mention-draft";
import { sendWithOwnerMentions } from "../relay/owner-mentions";
import { startingChatTitle } from "../solo/chat-title";
import { splitPartition } from "../relay/partition";
import { ChatNotStarted } from "../relay/channel-writes";
import { SoloDraftView } from "../solo/SoloPresentation";
import styles from "./NewChat.module.css";
import { DraftSlot } from "../solo/draft-slot";
import { CHAT_LABEL } from "./labels";
import { ScrollRow } from "../../shared/design-system/ui/ScrollRow";
import { useRecentContacts } from "./recent-contacts";
import { Button } from "../../shared/design-system/ui/Button";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { avatarMedia } from "../../shared/avatar-source";
import type { MentionPicks } from "../relay/messages";
import { WorkspaceControl } from "../solo/WorkspaceControl";
import { RecipientPicker } from "../direct-messages/RecipientPicker";
import { recipientView, type Recipient } from "../direct-messages/usePeople";
import {
  useVerifiedNames,
  withVerifiedNames,
} from "../profiles/useVerifiedNames";
import {
  REPLIES_HERE_LABEL,
  REPLIES_THREAD_LABEL,
  startingReplies,
} from "./replies";
import { rememberStartedAgent, useDefaultAgent } from "../solo/default-agent";
import type { RelaySession } from "../relay/session";
import { readView, writeView } from "../../shared/view-state";
import { knownAgentPubkeys } from "../agents/known";
import { MessageComposer } from "../messages/MessageComposer";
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
  // The workspace this chat will be filed in, kept with the draft. It starts
  // as the workspace New chat was opened from.
  const projectKey = `${draftKey}:new-project`;
  const [selectedProject, setSelectedProject] = useState(() => {
    const saved = readView<unknown>(scope, projectKey, projectId ?? "");
    return typeof saved === "string" ? saved : (projectId ?? "");
  });
  // The workspace control and `#` in the prompt both choose with this.
  const chooseProject = (project: string) => {
    if (project === selectedProject) return;
    setSelectedProject(project);
    writeView(scope, projectKey, project);
  };
  // Who is in the chat: people and agents. Nothing is pre-filled unless the
  // page was opened for a particular agent.
  const toKey = `${draftKey}:to`;
  const [to, setTo] = useState<readonly Recipient[] | null>(() => {
    const saved = readView<unknown>(scope, toKey, null);
    return Array.isArray(saved)
      ? saved.filter(
          (item): item is Recipient =>
            !!item &&
            typeof item.pubkey === "string" &&
            typeof item.name === "string",
        )
      : null;
  });
  const people = useMemo<readonly Recipient[]>(
    () =>
      to ??
      (agent && defaultAgent
        ? [
            {
              pubkey: defaultAgent.pubkey,
              name: defaultAgent.name,
              isAgent: true,
            },
          ]
        : []),
    [to, defaultAgent, agent],
  );
  // Focus opens in To while it is empty, in the composer once it has someone.
  const [startsInTo] = useState(() => people.length === 0);
  const toRow = useRef<HTMLDivElement>(null);
  const [toNudge, setToNudge] = useState(false);
  const changeTo = (next: Recipient[]) => {
    if (busy) return;
    if (next.length) setToNudge(false);
    setTo(next);
    writeView(scope, toKey, next.map(recipientView));
  };
  const verified = useVerifiedNames(session, people);
  const profiles = useSyncExternalStore(
    session.profiles.subscribe,
    session.profiles.snapshot,
  );
  const labels = useMemo(
    () =>
      withVerifiedNames(
        people.map((person) => {
          const current = profiles.get(person.pubkey);
          return current && !current.verified
            ? { ...person, name: current.name }
            : person;
        }),
        verified,
        profiles,
      ),
    [people, verified, profiles],
  );
  // To holds text that is not a recipient yet: Send waits, as in New message.
  const [toTyped, setToTyped] = useState(false);
  // Every agent in To is asked too: it shows in the composer's pill, where
  // removing it leaves it in the chat without asking it.
  const toAgentRecipients = useMemo(
    () =>
      people
        .filter((person) => person.isAgent)
        .map(({ pubkey, name }) => ({ pubkey, name })),
    [people],
  );
  const recent = useRecentContacts(
    session,
    useMemo(() => people.map((person) => person.pubkey), [people]),
  );
  const suggestions = [...recent.agents, ...recent.people];
  const [error, setError] = useState<string>();
  const submitting = useRef(false);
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
    picks?: MentionPicks,
  ) {
    const text = composerMarkdown(draft);
    if (submitting.current || !text.trim() || !available) return;
    submitting.current = true;
    setBusy(true);
    setError(undefined);
    // Everyone in To joins, and anyone tagged in the text, so a tag still
    // reaches its agent. Only the text's tags go out as tags: an untagged
    // message is Smart routing's to deliver.
    const tagged = addressed ?? mentionDraft(draft).recipients;
    const textTags = [...new Set(tagged.map((item) => item.pubkey))];
    const everyone = [
      ...people.map(({ pubkey, name, isAgent }) => ({
        pubkey,
        name,
        ...(isAgent ? { agent: true as const } : {}),
      })),
      ...tagged,
    ];
    const members = [...new Set(everyone.map((item) => item.pubkey))];
    // Agents answer in threads when people are in it from the start.
    const known = knownAgentPubkeys(
      session.profiles.snapshot(),
      session.agentChoices.snapshot(),
    );
    const replies = startingReplies(
      [...new Map(everyone.map((item) => [item.pubkey, item])).values()].filter(
        (item) =>
          item.pubkey !== session.viewer &&
          !item.agent &&
          !known.has(item.pubkey),
      ).length,
    );
    // The next new chat starts with the agent this one did.
    const startedWith = everyone.find(
      (item) => item.agent || item.pubkey === defaultAgent?.pubkey,
    )?.pubkey;
    const name = startingChatTitle(
      draft,
      splitPartition(scope)?.communityOrigin,
    );
    const project = selectedProject;
    try {
      // Finish uploads before anything is created, so a failed file blocks
      // the start instead of leaving an empty chat behind.
      const uploaded = await files.prepareForSend(new AbortController().signal);
      if (!mounted.current) return;
      if (project)
        void session.sidebarPreferences
          .assign(channelId, project)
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
      // Model and effort go to the chat's agents, tagged or only in To: the
      // chat is listed with these members from the start above, so the
      // message accepts a pick for any of them.
      const firstPicks: MentionPicks = Object.fromEntries(
        Object.entries(picks ?? {}).filter(
          // Kept to agents the relay layer knows as agents, by the same
          // lookup it checks, so a pick never fails the first send.
          ([pubkey]) => members.includes(pubkey) && known.has(pubkey),
        ),
      );
      try {
        signMessageTokens(draftTokens(draft), () =>
          sendWithOwnerMentions(
            session,
            explicitRecipientIds?.filter((id) => textTags.includes(id)),
            () =>
              Object.keys(firstPicks).length
                ? session.messages.send(
                    channelId,
                    text,
                    textTags,
                    uploaded,
                    undefined,
                    [],
                    firstPicks,
                  )
                : session.messages.send(
                    channelId,
                    text,
                    textTags,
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
      writeView(scope, projectKey, null);
      writeView(scope, toKey, null);
      draftEdited(undefined);
      if (mounted.current) {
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
      if (mounted.current)
        setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      submitting.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  return (
    <SoloDraftView
      placement="center"
      header={<h2 className="sr-only">New chat</h2>}
    >
      <div data-new-chat-start="" className={styles.start}>
        <div className={styles.above}>
          <div className={styles.to} ref={toRow}>
            <RecipientPicker
              session={session}
              scope={scope}
              selected={[...people]}
              labels={labels}
              disabled={busy}
              appearance="inline"
              placeholders={{
                empty: "Add people or agents…",
                more: "Add another…",
              }}
              onChange={changeTo}
              initiallyOpen={startsInTo}
              searchOnly
              onComplete={() =>
                prompt.current
                  ?.querySelector<HTMLElement>(
                    'textarea, [contenteditable="true"]',
                  )
                  ?.focus()
              }
              onTyped={setToTyped}
            />
            {!busy && suggestions.length > 0 && (
              <ScrollRow
                as="ul"
                aria-label="Suggested people and agents"
                className={styles.suggestions}
              >
                {suggestions.map((person) => (
                  <li key={person.pubkey}>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline-subtle"
                      aria-label={`Add ${person.name}${person.isAgent ? ", Agent" : ""}`}
                      onClick={() =>
                        changeTo([...people, recipientView(person)])
                      }
                    >
                      <Avatar
                        alt=""
                        size="small"
                        fallback={person.name}
                        src={avatarMedia(person.picture, session.media)}
                        shape={person.isAgent ? "squircle" : "circle"}
                      />
                      {person.name}
                    </Button>
                  </li>
                ))}
              </ScrollRow>
            )}
            {toNudge && (
              <p role="status" className="mt-1 text-body-sm text-danger">
                Add someone to start the chat.
              </p>
            )}
          </div>
        </div>
        <div
          data-new-chat-prompt=""
          ref={prompt}
          onKeyDownCapture={(event) => {
            // Nobody to send to: Send stays off, and Enter points to To.
            if (
              event.key !== "Enter" ||
              event.shiftKey ||
              event.nativeEvent.isComposing ||
              people.length ||
              busy
            )
              return;
            const field = event.target as HTMLElement;
            if (!field.closest('textarea, [contenteditable="true"]')) return;
            if (
              !(
                field.textContent ?? (field as HTMLTextAreaElement).value
              )?.trim()
            )
              return;
            event.preventDefault();
            event.stopPropagation();
            setToNudge(true);
            toRow.current?.querySelector<HTMLInputElement>("input")?.focus();
          }}
        >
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
            agentRoute
            routeFollows={toAgentRecipients}
            autoFocus={!startsInTo}
            trailingTool={
              session.sidebarPreferences ? (
                <WorkspaceControl
                  session={session}
                  value={selectedProject}
                  onChange={chooseProject}
                  disabled={busy}
                />
              ) : undefined
            }
            workspace={
              session.sidebarPreferences && !busy
                ? {
                    preferences: session.sidebarPreferences,
                    choose: chooseProject,
                  }
                : undefined
            }
            submission={{
              draftKey: composerKey,
              locked: busy,
              disabled: busy || !available || toTyped || !people.length,
              attachments: true,
              models: true,
              onDraftChange: draftEdited,
              submit: (
                draft,
                files,
                addressed,
                picks,
                _draftPicks,
                _revision,
                explicitRecipientIds,
              ) => {
                void start(
                  draft,
                  files,
                  addressed,
                  explicitRecipientIds,
                  picks,
                );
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
      </div>
    </SoloDraftView>
  );
}
