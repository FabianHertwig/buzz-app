import type { Node as EditorNode } from "prosemirror-model";
import { PROFILE_CACHE_BASE, profileRosterRoom } from "../relay/budget";
import { scanMarkdown } from "../relay/message-content";
import { normalizeName } from "../search/person-match";
import {
  composerMarkdownContext,
  projectComposerDocument,
} from "./composer-document";
import type { ComposerSession } from "./composer-session";
import type { MentionRecipient } from "./mention-draft";
import { mentionAdmission, mentionChannel } from "./mention-admission";
import { bareHostParts, messageLinkParts } from "./message-link-parts";
import { pastedHandles } from "./pasted-handles";

const UNMENTIONABLE = new Set([
  "code",
  "inlineCode",
  "link",
  "linkReference",
  "image",
  "imageReference",
  "definition",
  "html",
  "blockquote",
]);

/** Source spans of Markdown where a handle mentions no one: code, links,
 * images, raw HTML and quotes. Undefined when the Markdown nests too deeply
 * to read. */
export function unmentionableRanges(text: string) {
  const { tree, tooDeep } = scanMarkdown(text);
  if (tooDeep) return;
  const ranges: { start: number; end: number }[] = [];
  const pending = [tree];
  for (let node = pending.pop(); node; node = pending.pop()) {
    if (!UNMENTIONABLE.has(node.type)) {
      pending.push(...(node.children ?? []));
      continue;
    }
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start !== undefined && end !== undefined) ranges.push({ start, end });
  }
  return ranges;
}

/** Only standalone handles in pasted prose, never existing chips, links, code,
 * quoted text or a partial handle joined to text outside the paste. */
export function pastedMentionRanges(
  doc: EditorNode,
  start: number,
  end: number,
) {
  const source = projectComposerDocument(doc);
  if (!source.draft.text.slice(start, end).includes("@")) return [];
  const context = composerMarkdownContext(doc, source);
  const unmentionable = unmentionableRanges(context.text);
  if (!unmentionable) return [];
  const blocked = [...context.protected, ...source.tokens, ...unmentionable];
  messageLinkParts(context.text, undefined, (start, end) =>
    blocked.push({ start, end }),
  );
  let offset = 0;
  for (const part of bareHostParts(context.text)) {
    if (part.url)
      blocked.push({ start: offset, end: offset + part.text.length });
    offset += part.text.length;
  }
  doc.descendants((node, position) => {
    if (node.type.name !== "blockquote") return;
    blocked.push({
      start: source.source(position),
      end: source.source(position + node.nodeSize),
    });
    return false;
  });
  return pastedHandles(context.text).filter(
    ({ start: from, end: to }) =>
      from >= start &&
      to <= end &&
      !blocked.some((range) => from < range.end && to > range.start),
  );
}

/** One budgeted roster read per paste, shared by every pending handle. No
 * directory searches or outside invitations: external handles are not identity
 * proof. An incomplete roster cannot establish that a name is unique. */
async function resolvePastedMentions(
  session: ComposerSession,
  channelId: string,
  inviteAgents: boolean,
  names: ReadonlySet<string>,
  signal: AbortSignal,
  roster?: () => readonly MentionRecipient[] | undefined,
): Promise<ReadonlyMap<string, MentionRecipient | null>> {
  const channel = mentionChannel(session, channelId);
  const members = channel?.members;
  const result = new Map<string, MentionRecipient | null>();
  if (!channel || !members?.length || channel.archived || channel.readOnly)
    return result;
  const limit = profileRosterRoom(
    session.profiles.limit?.() ?? PROFILE_CACHE_BASE,
  );
  await session.profiles.ensure(members.slice(0, limit), "background");
  if (signal.aborted || !(await verifiedAliasesReady(session, members, signal)))
    return result;
  // Membership may have changed while reading. Never use an old roster to
  // decide uniqueness, or promote someone who has since left.
  const current = mentionChannel(session, channelId)?.members;
  const memberKeys = new Set(members);
  if (
    !current ||
    current.length !== members.length ||
    current.some((key) => !memberKeys.has(key))
  )
    return result;
  const profiles = session.profiles.snapshot();
  const unnamed = session.profiles.unnamed?.();
  if (members.some((key) => !profiles.has(key) && !unnamed?.has(key)))
    return result;
  const admits = mentionAdmission(session, channelId, inviteAgents, roster?.());
  for (const pubkey of members) {
    const profile = profiles.get(pubkey);
    if (!profile || profile.nameIsFallback) continue;
    const aliases = new Set(
      [profile.name, profile.verified?.username, profile.verified?.fullName]
        .filter((name): name is string => !!name)
        .map(normalizeName),
    );
    for (const name of aliases) {
      if (!names.has(name)) continue;
      result.set(
        name,
        result.has(name) || !admits(pubkey)
          ? null
          : { pubkey, name: profile.name },
      );
    }
  }
  return result;
}

/** Ordinary profiles and verified aliases arrive independently. A completed
 * empty verified read is evidence too; a cached or unsupported read is not. */
async function verifiedAliasesReady(
  session: ComposerSession,
  members: readonly string[],
  signal: AbortSignal,
): Promise<boolean> {
  const profiles = session.profiles;
  if (!profiles.verifiedEvidence || signal.aborted) return false;
  const ready = () => {
    const evidence = profiles.verifiedEvidence?.();
    return (
      !!evidence &&
      (!evidence.authority || members.every((key) => evidence.checked.has(key)))
    );
  };
  if (ready()) return true;
  return new Promise((resolve) => {
    const finish = (value: boolean) => {
      stop();
      signal.removeEventListener("abort", abort);
      resolve(value);
    };
    const abort = () => finish(false);
    const changed = () => {
      if (ready()) finish(true);
    };
    const stop = profiles.subscribe(changed);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    else changed();
  });
}

/** Share only an in-flight read. Redo starts a fresh read of membership and
 * aliases, and removing the last pending chip releases the subscription. */
export function pastedMentionResolver(
  session: ComposerSession,
  channelId: string,
  inviteAgents: boolean,
  handles: readonly string[],
  roster?: () => readonly MentionRecipient[] | undefined,
) {
  const names = new Set(handles.map(normalizeName));
  let batch:
    | {
        controller: AbortController;
        users: Set<AbortSignal>;
        result: Promise<ReadonlyMap<string, MentionRecipient | null>>;
      }
    | undefined;
  return async (name: string, signal: AbortSignal) => {
    if (signal.aborted) return null;
    if (!batch) {
      const controller = new AbortController();
      batch = {
        controller,
        users: new Set(),
        result: resolvePastedMentions(
          session,
          channelId,
          inviteAgents,
          names,
          controller.signal,
          roster,
        ).catch(() => new Map<string, MentionRecipient | null>()),
      };
    }
    const read = batch;
    read.users.add(signal);
    const release = () => {
      read.users.delete(signal);
      if (!read.users.size) {
        read.controller.abort();
        if (batch === read) batch = undefined;
      }
    };
    signal.addEventListener("abort", release, { once: true });
    try {
      const people = await read.result;
      return signal.aborted ? null : (people.get(normalizeName(name)) ?? null);
    } finally {
      signal.removeEventListener("abort", release);
      release();
    }
  };
}
