import {
  createContext,
  useContext,
  useLayoutEffect,
  useMemo,
  type ReactNode,
} from "react";
import { EditorState } from "prosemirror-state";
import { clearView, readView, writeView } from "../../shared/view-state";
import type { RelaySession } from "../relay/session";
import type { ComposerRecipientSet } from "../conversation/contracts";
import { followUpQueue } from "./follow-up-queue";
import { draftHasContent } from "./draft-content";
import { composerMarkdown } from "./composer-markdown";
import {
  distinctTokens,
  draftTokens,
  messageTokenTags,
} from "./message-tokens";
import {
  composerSchema,
  projectComposerDocument,
  readComposerDocument,
} from "./composer-document";
import {
  draftTeams,
  MAX_DRAFT_GIFS,
  draftAgentsKey,
  authoredDraft,
  mentionDraft,
  savedDraft,
  type MentionDraft,
  type MentionRecipient,
} from "./mention-draft";

type ReplyHold = {
  /** Nothing under the workspace sends while its page confirms the target. */
  held: boolean;
  /** Where the main composer keeps text typed while held. */
  draftKey?: string | undefined;
  /** Identifies a release. While set, the confirmed target's main composer takes
   * the held text when it mounts, however late its conversation loads. */
  release?: number | undefined;
  /** The workspace's `composerDefault`, for its main composer only. */
  composerDefault?: string | ComposerRecipientSet | undefined;
};

type Draft = Omit<ReplyHold, "held">;
const none: Draft = {};
const ReplyHoldContext = createContext<ReplyHold>({ held: false });
const WorkspaceDraft = createContext<Draft>(none);
// The draft the workspace's main reader offers to its own composer.
const MainDraft = createContext<Draft>(none);
// The draft a reader claimed, for the one composer it marks as its own.
const ClaimedDraft = createContext<Draft>(none);

export function useReplyHold() {
  return useContext(ReplyHoldContext);
}

type Visit = { held: boolean; release?: { visit: string; count: number } };
// A page often renders the release with a new workspace tree, so the hold
// and its release outlive the components that show them.
const workspaces = new Map<string, Visit>();
// Each release is a new token, so a composer that carried an earlier release
// of the same workspace still carries the next one.
let releases = 0;

/** Holds a workspace's replies. Text typed while held belongs to this
 * workspace `id`, not to the target it shows, until a release confirms one. */
export function ReplyHold({
  id,
  held: requested,
  target,
  session,
  channelId,
  composerDefault,
  children,
}: {
  id: string;
  held: boolean;
  /** Who the main composer starts addressed to; see ConversationWorkspaceProps. */
  composerDefault?: string | ComposerRecipientSet | undefined;
  /** Identifies the target shown; a release confirms only this one. */
  target: string;
  /** The target's chat, whose queued messages wait while held. */
  session: RelaySession;
  channelId: string;
  children: ReactNode;
}) {
  // A nested workspace inherits the send restriction, but owns its draft
  // and releases it only once both destinations have been confirmed.
  const held = useReplyHold().held || requested;
  const visit = `${id}\n${target}`;
  const last = workspaces.get(id);
  let release = last?.release;
  if (last && held !== last.held)
    release = held ? undefined : { visit, count: ++releases };
  // A later move was never confirmed.
  else if (release && release.visit !== visit) release = undefined;
  if (!held && !release) workspaces.delete(id);
  else if (held !== last?.held || release !== last?.release)
    workspaces.set(id, { held, ...(release ? { release } : {}) });
  // Queued messages wait for the workspace, not for a composer it shows, so
  // the hold lasts while a reader swaps one composer for another.
  useLayoutEffect(() => {
    if (held) return followUpQueue(session).hold(channelId);
  }, [held, session, channelId]);
  // Every message row reads the hold, so its value changes only with it.
  const hold = useMemo(() => ({ held }), [held]);
  const count = release?.count;
  // By value: a page may pass a new, equal array on every render.
  const defaultKey = defaultValueKey(composerDefault);
  const draft = useMemo(
    () => ({
      draftKey: `reply-hold:${id}`,
      release: count,
      composerDefault:
        defaultKey === undefined ? undefined : JSON.parse(defaultKey),
    }),
    [id, count, defaultKey],
  );
  return (
    <ReplyHoldContext value={hold}>
      <WorkspaceDraft value={draft}>{children}</WorkspaceDraft>
    </ReplyHoldContext>
  );
}

/** A page's default as a stable key. Anything else a page passes is no default,
 * so it never throws here or stands in the way of a plugin's. */
function defaultValueKey(value: unknown): string | undefined {
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value))
    return JSON.stringify(value.filter((key) => typeof key === "string"));
  if ((value as { source?: unknown } | null)?.source === "latest-message")
    return JSON.stringify({ source: "latest-message" });
}

/** Ends a release once the target's composer has nothing left to take, so a
 * later visit shows the target's draft without confirming it again. */
export function endRelease(count: number) {
  for (const [id, visit] of workspaces)
    if (!visit.held && visit.release?.count === count) workspaces.delete(id);
}

/** Passes the hold, and no held draft, to what a composer renders. `active`
 * keeps a released composer held for the commit that moves its text. */
export function StillHeld({
  active,
  children,
}: {
  active: boolean;
  children: ReactNode;
}) {
  const held = useReplyHold().held || active;
  const value = useMemo(() => ({ held }), [held]);
  return <ReplyHoldContext value={value}>{children}</ReplyHoldContext>;
}

/** Marks the workspace's main reader. Only the one composer it marks keeps
 * held text; anything else it shows keeps its own draft. */
export function HeldReplies({ children }: { children: ReactNode }) {
  return <MainDraft value={useContext(WorkspaceDraft)}>{children}</MainDraft>;
}

/** Takes a reader's offered draft for its own composer and offers nothing to
 * the readers it shows. */
export function ClaimMainDraft({ children }: { children: ReactNode }) {
  const draft = useContext(MainDraft);
  return (
    <MainDraft value={none}>
      <ClaimedDraft value={draft}>{children}</ClaimedDraft>
    </MainDraft>
  );
}

/** Offers the claimed draft to a reader that this one shows in its place. */
export function PassMainDraft({ children }: { children: ReactNode }) {
  const draft = useContext(ClaimedDraft);
  return (
    <ClaimedDraft value={none}>
      <MainDraft value={draft}>{children}</MainDraft>
    </ClaimedDraft>
  );
}

/** The reader's own composer. Until `known` shows it is the target's composer,
 * a released workspace keeps it held and its text in the held slot. */
export function MainComposer({
  known = true,
  children,
}: {
  known?: boolean;
  children: ReactNode;
}) {
  const { held } = useReplyHold();
  const draft = useContext(ClaimedDraft);
  const waiting = !known && draft.release !== undefined;
  const value = useMemo(
    () =>
      waiting
        ? {
            held: true,
            draftKey: draft.draftKey,
            composerDefault: draft.composerDefault,
          }
        : { held, ...draft },
    [waiting, held, draft],
  );
  return (
    <ClaimedDraft value={none}>
      <ReplyHoldContext value={value}>{children}</ReplyHoldContext>
    </ClaimedDraft>
  );
}

const untouched = (draft: MentionDraft) => !draftHasContent(draft);

/** Moves held text, and any agents picked for it, into the confirmed target's
 * draft. Of the held composer's own suggestions, only `members` go along. A
 * saved draft keeps its content and formatting, and the held text follows it
 * after an empty line. The held text is removed only after the draft has it,
 * so a repeated call adds nothing and a failed write loses nothing. Plugin
 * chips from both join the draft's row, each once; when they can't go together,
 * as when two share an id but differ or they wouldn't fit one message, the
 * text, chips and picked agents of both stay as they are. Returns whether the
 * held slot no longer needs a carry. */
export function carryHeldDraft(
  scope: string,
  from: string,
  to: string,
  members?: readonly string[],
) {
  const stored = readView<unknown>(scope, from, null);
  if (stored === null) return true;
  const held = mentionDraft(stored);
  const savedValue = readView<unknown>(scope, to, null);
  const saved = mentionDraft(savedValue);
  // Even a draft emptied by hand owns its recipients. Only what a send left
  // behind permits the held composer's automatic suggestions.
  const authored = authoredDraft(savedValue);
  // Worked out before anything is written, so a merge the chips refuse leaves
  // the target's picked agents alone too.
  let next: MentionDraft | undefined;
  if (!untouched(held)) {
    const previous = authored ? saved : mentionDraft("");
    const incoming = withoutSuggestions(
      held,
      (key) => !authored && (!members || members.includes(key)),
    );
    if (!untouched(incoming)) {
      next = untouched(previous) ? incoming : append(previous, incoming);
      if (!next) return false;
    }
  }
  // The target's own pick wins. An empty pick only set the held agents aside,
  // which says nothing about a draft the target already has.
  const agents = readView<unknown>(scope, draftAgentsKey(from), null);
  const picked = Array.isArray(agents) && !!agents.length;
  if (
    agents !== null &&
    readView<unknown>(scope, draftAgentsKey(to), null) === null &&
    (!authored || picked) &&
    !writeView(scope, draftAgentsKey(to), agents)
  )
    return false;
  if (next && !writeView(scope, to, savedDraft(next))) return false;
  try {
    clearView(scope, from, draftAgentsKey(from));
  } catch {
    // Storage that cannot clear keeps the held text; the draft already has it.
  }
  return true;
}

function withoutSuggestions(
  held: MentionDraft,
  keep: (pubkey: string) => boolean,
): MentionDraft {
  const doc = readComposerDocument(held, [
    ...held.recipients,
    ...(held.quiet ?? []),
  ]);
  const source = projectComposerDocument(doc);
  const drop = (person: MentionRecipient) =>
    !!person.automatic && !keep(person.pubkey);
  if (!source.draft.recipients.some(drop)) return held;
  const tr = EditorState.create({ doc }).tr;
  for (const person of [...source.draft.recipients].reverse()) {
    if (!drop(person)) continue;
    const end = person.end + (source.draft.text[person.end] === " " ? 1 : 0);
    tr.delete(source.position(person.start), source.position(end, -1));
  }
  const { pending: _pending, ...draft } = projectComposerDocument(tr.doc).draft;
  const { quiet: _quiet, ...rest } = held;
  return { ...rest, ...draft };
}

function append(
  saved: MentionDraft,
  held: MentionDraft,
): MentionDraft | undefined {
  const first = readComposerDocument(saved, [
    ...saved.recipients,
    ...(saved.quiet ?? []),
  ]);
  const second = readComposerDocument(held, [
    ...held.recipients,
    ...(held.quiet ?? []),
  ]);
  const doc = composerSchema.nodes.doc.create(
    null,
    first.content
      .addToEnd(composerSchema.nodes.paragraph.create())
      .append(second.content),
  );
  const { pending: _pending, ...draft } = projectComposerDocument(doc).draft;
  const chatCards = [
    ...new Set([...(saved.chatCards ?? []), ...(held.chatCards ?? [])]),
  ];
  const gifs = [...(saved.gifs ?? []), ...(held.gifs ?? [])].slice(
    0,
    MAX_DRAFT_GIFS,
  );
  const forward = saved.forward ?? held.forward;
  const kept = (saved.chips ?? []).map((chip) => JSON.stringify(chip));
  const chips = [
    ...(saved.chips ?? []),
    ...(held.chips ?? []).filter(
      (chip) => !kept.includes(JSON.stringify(chip)),
    ),
  ];
  const merged: MentionDraft = {
    ...draft,
    ...(chatCards.length ? { chatCards } : {}),
    ...(gifs.length ? { gifs } : {}),
    ...(forward ? { forward } : {}),
    ...(chips.length ? { chips } : {}),
  };
  if (!chips.length) return merged;
  // Two plugin chips with one id but different items can't both go, nor can
  // more chips than the tag holds or fits beside the text.
  const ids = chips.map((chip) => JSON.stringify([chip.owner, chip.id]));
  if (new Set(ids).size !== ids.length) return undefined;
  try {
    messageTokenTags(
      distinctTokens(draftTokens(merged)),
      composerMarkdown(merged),
      draftTeams(merged),
    );
  } catch {
    return undefined;
  }
  return merged;
}
