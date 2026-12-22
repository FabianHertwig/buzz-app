import { forwardReference, type ForwardReference } from "./forward-clipboard";
import { canonicalChatCard } from "./chat-cards";
import { composerToken, type ComposerToken } from "./composer-token";
import { chipLabel } from "./composer-token";
import type { TeamMention } from "../relay/team-mentions";
import {
  projectComposerDocument,
  readComposerDocument,
  readComposerSnapshot,
} from "./composer-document";

export type MentionRecipient = Readonly<{
  pubkey: string;
  name: string;
  /** A recipient selected in the editor. Automatic and legacy spans omit it. */
  explicit?: true;
  /** Buzz put this tag in itself, from the thread or the viewer's history. A
   * recipient set's suggestion is `automatic` instead, never both: it is saved and
   * sent differently. */
  seeded?: true;
  /** The chooser offered this recipient as an agent. */
  agent?: true;
  /** Typed with `@.`: the message names them without notifying them, as a
   * reference. A quiet span is kept in the draft's `quiet`, never in its
   * `recipients`. */
  quiet?: true;
  /** Suggested by a recipient set, not chosen by the viewer. */
  automatic?: true;
}>;
/** One recipient on a span. A team chip projects one per member, each with
 * the team's name as `team`: then the span is `@team`, not `@name`. */
export type DraftRecipient = MentionRecipient &
  Readonly<{ start: number; end: number; team?: string }>;

let humanMentionSelection = false;
/** The host's own composer entry points can collect local send evidence. */
export const hostComposerProvenance = Symbol("host composer provenance");
/** The bundled picker and completion UI own the browser event. Plugin commands
 * can insert recipients, but only this synchronous selection carries proof. */
export function withHumanMentionSelection<T>(event: Event, select: () => T): T {
  const previous = humanMentionSelection;
  humanMentionSelection = event.isTrusted;
  try {
    return select();
  } finally {
    humanMentionSelection = previous;
  }
}

export function editorMention({
  pubkey,
  name,
  agent,
  quiet,
  seeded,
}: MentionRecipient): MentionRecipient {
  return {
    pubkey,
    name,
    ...(humanMentionSelection ? { explicit: true } : {}),
    ...(agent === true ? { agent } : {}),
    ...(quiet === true ? { quiet } : {}),
    ...(seeded === true && !humanMentionSelection ? { seeded } : {}),
  };
}

export const hasHumanMentionSelection = () => humanMentionSelection;
/** `text` without the spans `recipients` cover; a team's span counts once. */
export function withoutSpans(
  text: string,
  recipients: readonly Readonly<{ start: number; end: number }>[],
) {
  const spans = [
    ...new Map(
      recipients.map((item) => [`${item.start}:${item.end}`, item]),
    ).values(),
  ].sort((a, b) => b.start - a.start);
  for (const { start, end } of spans)
    text = text.slice(0, start) + text.slice(end);
  return text;
}
// Serializable draft metadata must not expose editor implementation types to plugins.
export type ComposerSnapshot = { version: 1; content: unknown };
/** A name Space committed before the chooser could decide. The editor resolves
 * it off-screen into a recipient or back into prose; it is never a recipient. */
export type PendingMention = Readonly<{
  id: string;
  name: string;
  start: number;
  end: number;
}>;
export type MentionDraft = {
  text: string;
  forward?: ForwardReference | null;
  /** Chat links staged above the editor; serialized with the caption. */
  chatCards?: readonly string[];
  /** GIF image Markdown staged in the attachment row; sent after the caption. */
  gifs?: readonly string[];
  /** Plugin chips in the row above the editor, signed with the message. They
   * are never in its text. */
  chips?: readonly PluginToken[];
  recipients: readonly DraftRecipient[];
  /** People named with `@.`: sent as references, so the message names them
   * without notifying them. Never recipients. */
  quiet?: readonly DraftRecipient[];
  /** Projection of the live document only; `mentionDraft()` never restores one. */
  pending?: readonly PendingMention[];
  document?: ComposerSnapshot;
};
// A name ends at the next character that is not a letter, mark, digit or
// underscore. The timeline also ends a signed name at punctuation, quotes and
// the inline Markdown delimiters *, ~ and `, so typing `’s` or a closing
// delimiter after a chip keeps its recipient here, however the character
// arrives, and an underscore continues the name in both. A combining mark
// differs: it changes the name's last letter, so it continues the name here,
// while the timeline matches only letters, digits and underscores and ends the
// name before the mark.
export const mentionBoundary = (text: string, end: number) =>
  end === text.length ||
  !/[\p{L}\p{M}\p{N}_]/u.test(String.fromCodePoint(text.codePointAt(end) ?? 0));
/** The keys that, typed straight after a name, select it as Space does
 * (mentions README §5): Space, or closing punctuation, which stays after the
 * mention in place of the space. Tab, Enter and a click select the highlighted
 * row. */
export const MENTION_END_KEYS = Object.freeze([
  " ",
  ".",
  ",",
  "!",
  "?",
  ";",
  ":",
  ")",
  "'",
  "’",
  '"',
  "”",
]);
/** Whether `key` is one of {@link MENTION_END_KEYS}. */
export const mentionTerminator = (key: string) =>
  MENTION_END_KEYS.includes(key);
export const MAX_DRAFT_GIFS = 10;
export type PluginToken = Extract<ComposerToken, { kind: "plugin" }>;
/** A saved row's plugin chips, each once by owner and id; others drop. */
function savedChips(value: unknown): PluginToken[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  return value.slice(0, 32).flatMap((item) => {
    const token = composerToken(item);
    if (token?.kind !== "plugin") return [];
    const key = JSON.stringify([token.owner, token.id]);
    if (seen.has(key)) return [];
    seen.add(key);
    return [token];
  });
}
/** The lone image Markdown a staged GIF keeps, as the picker writes it. */
export function stageableGif(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 2048 &&
    /^!\[[^\]]*\]\([^()\s]+\)$/.test(value)
  );
}
/** Old text-only drafts remain text-only: restoring prose never creates notifications. */
export function mentionDraft(value: unknown): MentionDraft {
  if (typeof value === "string") return { text: value, recipients: [] };
  if (!value || typeof value !== "object") return { text: "", recipients: [] };
  const record = value as Record<string, unknown>;
  const doc = readComposerSnapshot(record.document);
  const { text, recipients, quiet, document } = doc
    ? projectComposerDocument(doc).draft
    : record;
  if (typeof text !== "string") return { text: "", recipients: [] };
  const spans = (list: unknown, teams: boolean) =>
    Array.isArray(list)
      ? list.filter(
          (item): item is DraftRecipient =>
            !!item &&
            typeof item === "object" &&
            typeof item.pubkey === "string" &&
            /^[0-9a-f]{64}$/.test(item.pubkey) &&
            typeof item.name === "string" &&
            !!item.name.trim() &&
            (item.team === undefined || (teams && chipLabel(item.team))) &&
            Number.isInteger(item.start) &&
            Number.isInteger(item.end) &&
            item.start >= 0 &&
            item.end <= text.length &&
            text.slice(item.start, item.end) === `@${item.team ?? item.name}` &&
            mentionBoundary(text, item.end),
        )
      : [];
  const safe = spans(recipients, true).filter((item) => item.quiet !== true);
  const named = spans(quiet, false).filter((item) => item.quiet === true);
  // Drafts saved before the rename keep their cards under `sessionCards`.
  const cards = Array.isArray(record.chatCards)
    ? record.chatCards
    : record.sessionCards;
  return {
    text,
    ...("forward" in record
      ? { forward: forwardReference(record.forward) ?? null }
      : {}),
    ...(Array.isArray(cards) && cards.length
      ? {
          chatCards: cards
            .map(canonicalChatCard)
            .filter((item): item is string => item !== undefined)
            .slice(0, 32),
        }
      : {}),
    ...(Array.isArray(record.gifs) && record.gifs.length
      ? {
          gifs: [...new Set(record.gifs.filter(stageableGif))].slice(
            0,
            MAX_DRAFT_GIFS,
          ),
        }
      : {}),
    ...(savedChips(record.chips).length
      ? { chips: savedChips(record.chips) }
      : {}),
    // See `savedDraft`: a generated document only carries the suggestions.
    ...(doc && record.generated !== true
      ? { document: document as ComposerSnapshot }
      : {}),
    recipients: safe
      .slice(0, 32)
      .map(
        ({
          pubkey,
          name,
          team,
          start,
          end,
          explicit,
          agent,
          automatic,
          seeded,
        }) => ({
          pubkey,
          name,
          ...(team === undefined ? {} : { team }),
          start,
          end,
          ...(explicit === true ? { explicit } : {}),
          ...(agent === true ? { agent } : {}),
          ...(automatic === true ? { automatic } : {}),
          ...(seeded === true && automatic !== true ? { seeded } : {}),
        }),
      ),
    ...(named.length
      ? {
          // Not trimmed: a paste over the limit is refused whole, never cut
          // short into plain text.
          quiet: named.map(({ pubkey, name, start, end }) => ({
            pubkey,
            name,
            start,
            end,
            quiet: true as const,
          })),
        }
      : {}),
  };
}
/** What counts as a draft everywhere: text, an attached chat or GIF, a
 * plugin chip, or `files`.
 * A typed tag is text the person put there; the composer no longer saves
 * tags of its own, and the ones earlier releases saved are not content. */
export function hasDraftContent(value: MentionDraft, files = 0): boolean {
  return (
    !!value.forward ||
    files > 0 ||
    !!value.chatCards?.length ||
    !!value.gifs?.length ||
    !!value.chips?.length ||
    (!!value.text.trim() && !legacyFollowupDraft(value))
  );
}
/** One draft with everything in both: `first`, then `second`, unless one's
 * text only continues the other's. A plugin chip in both is as `second`, the
 * newer, has it. */
export function joinDrafts(
  first: MentionDraft,
  second: MentionDraft,
): MentionDraft {
  const document = (draft: MentionDraft) =>
    readComposerDocument(draft, [...draft.recipients, ...(draft.quiet ?? [])]);
  const start = document(first);
  const joined = second.text.startsWith(first.text)
    ? second
    : first.text.startsWith(second.text)
      ? first
      : projectComposerDocument(
          start.copy(start.content.append(document(second).content)),
        ).draft;
  const forward = second.forward ?? first.forward;
  const chatCards = [
    ...new Set([...(first.chatCards ?? []), ...(second.chatCards ?? [])]),
  ];
  const gifs = [...new Set([...(first.gifs ?? []), ...(second.gifs ?? [])])];
  const chips = [
    ...new Map(
      [...(first.chips ?? []), ...(second.chips ?? [])].map((chip) => [
        JSON.stringify([chip.owner, chip.id]),
        chip,
      ]),
    ).values(),
  ];
  return {
    ...joined,
    ...(forward ? { forward } : {}),
    ...(chatCards.length ? { chatCards } : {}),
    ...(gifs.length ? { gifs } : {}),
    ...(chips.length ? { chips } : {}),
  };
}
/** A remembered-agent follow-up that a release through preview.177.1 saved
 * as the draft: selected recipients and nothing else, without the editor
 * snapshot every typed draft carries. Relay history seeds it now. */
export function legacyFollowupDraft(value: MentionDraft): boolean {
  return !value.document && addressingOnly(value);
}
/** Where a draft keeps the agents the viewer picked in its Solo toolbar. */
export const draftAgentsKey = (draftKey: string) => `${draftKey}:agents`;
/** `draft` as every save writes it: whom a set suggested is only in the
 * document, where an earlier build doesn't look, never in `recipients`. A draft
 * the editor never wrote, as a send leaves, gets a document for this alone,
 * marked `generated` so reading it back doesn't make the draft the viewer's.
 * Suggested tags alone are not a draft: the set gives them again. */
export function savedDraft(
  draft: MentionDraft,
): MentionDraft & { generated?: true } {
  const recipients = draft.recipients.filter((person) => !person.automatic);
  if (recipients.length === draft.recipients.length) return draft;
  if (draft.document) return { ...draft, recipients };
  if (!recipients.length && addressingOnly(draft))
    return { ...draft, text: "", recipients };
  const { document } = projectComposerDocument(
    readComposerDocument(draft, [...draft.recipients, ...(draft.quiet ?? [])]),
  ).draft;
  return { ...draft, recipients, document, generated: true };
}
/** What storage holds once `draft` is saved. Compare storage with this, never
 * with the open draft, which keeps its suggestions among its recipients. */
export const draftRevision = (draft: MentionDraft) =>
  JSON.stringify(savedDraft(draft));
/** Whether a saved draft is the viewer's, even emptied by hand: the editor
 * saves its document snapshot. What a send leaves behind has none, and nor
 * does a follow-up an earlier release saved. Pass null for nothing saved. */
export function authoredDraft(saved: unknown): boolean {
  if (saved === null) return false;
  const draft = mentionDraft(saved);
  return !!draft.document || !!draft.quiet?.length || hasDraftContent(draft);
}
/** Selected recipients and nothing else: no prose outside their spans and no
 * attached chat or GIF. */
export function addressingOnly(value: MentionDraft): boolean {
  if (
    value.forward ||
    !value.recipients.length ||
    value.quiet?.length ||
    value.chatCards?.length ||
    value.gifs?.length ||
    value.chips?.length
  )
    return false;
  return !withoutSpans(value.text, value.recipients).trim();
}
/** Prefill exact, already-selected identities; never infer recipients from prose.
 * Whoever a set suggested stays suggested, unless the viewer tagged them too. */
export function followupDraft(
  recipients: readonly MentionRecipient[],
): MentionDraft {
  const next: MentionDraft = { text: "", recipients: [] };
  const spans: DraftRecipient[] = [];
  const unique = new Map(recipients.map((item) => [item.pubkey, item]));
  for (const { pubkey, name } of [...unique.values()].slice(0, 32)) {
    const start = next.text.length;
    const text = `@${name} `;
    if (start + text.length > 16000) break;
    next.text += text;
    const automatic = recipients.every(
      (item) => item.pubkey !== pubkey || item.automatic,
    );
    spans.push({
      pubkey,
      name,
      start,
      end: next.text.length - 1,
      ...(automatic ? { automatic } : { seeded: true as const }),
    });
  }
  return mentionDraft({ text: next.text, recipients: spans });
}

/** The saved teams `draft` tags, each with every member its chips tag. */
export function draftTeams(
  draft: Pick<MentionDraft, "recipients">,
): readonly TeamMention[] {
  const teams = new Map<string, Set<string>>();
  for (const { team, pubkey } of draft.recipients)
    if (team !== undefined)
      teams.set(team, (teams.get(team) ?? new Set()).add(pubkey));
  return [...teams].map(([name, members]) => ({
    name,
    members: [...members],
  }));
}
