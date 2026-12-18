import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import {
  composerChips,
  composerSchema,
  projectComposerDocument,
  readComposerSnapshot,
} from "./composer-document";
import { composerMarkdown } from "./composer-markdown";
import {
  composerToken,
  composerTokenText,
  foreignToken,
  type ComposerToken,
} from "./composer-token";
import type { MentionDraft } from "./mention-draft";
import { byteSize, OUTBOX_INPUT_MAX_BYTES } from "../relay/budget";
import { linkPart, messageParts } from "../relay/emoji";
import { parseGfm } from "../markdown/parse-cache";
import { spoilerDelimiters, spoilerSpans } from "./markdown-preparation";

/** A message's chips, signed by the author's own composer. Readers trust them
 * only as far as they trust that author. */
export const MESSAGE_TOKENS_TAG = "buzz-tokens-v1";
/** The SHA-256 of the text the chips were signed with. An editor that keeps
 * tags it doesn't know, as Stable's scheduled edit does, changes the text but
 * not this, so readers drop chips that no longer describe the text. */
export const MESSAGE_TOKENS_TEXT_TAG = "buzz-tokens-text";

/** The hex SHA-256 of a message's text, which binds its chips to it. */
export function tokensTextDigest(text: string) {
  return bytesToHex(sha256(utf8ToBytes(text)));
}
const MAX_BYTES = 16 * 1024;
/** Room a message event keeps for its id, key, signature, time and other
 * tags, beside its text and chips. */
const EVENT_RESERVE = 4 * 1024;

function checked(value: unknown): readonly ComposerToken[] {
  if (!Array.isArray(value) || !value.length || value.length > 32)
    throw new Error("Choose between 1 and 32 chips.");
  const tokens = value.filter((item) => !foreignToken(item)).map(composerToken);
  if (tokens.some((token) => !token))
    throw new Error("A chip is invalid. Select it again.");
  const keys = new Set(
    tokens.map((token) =>
      JSON.stringify([
        token?.kind,
        token?.id,
        token?.kind === "skill"
          ? token.target
          : token?.kind === "plugin"
            ? token.owner
            : "",
      ]),
    ),
  );
  if (keys.size !== tokens.length)
    throw new Error("Remove duplicate chips before sending.");
  return tokens as readonly ComposerToken[];
}

/** The chip tag for a message. Its size is measured as the tag sits in the
 * signed event, escaped once more. With `content`, it also checks the text
 * and chips fit one message together. */
export function messageTokenTags(
  tokens: readonly ComposerToken[],
  content?: string,
): string[][] {
  if (!tokens.length) return [];
  const known = checked(tokens);
  if (!known.length) return [];
  const json = JSON.stringify(known);
  const size = byteSize(json);
  if (size > MAX_BYTES)
    throw new Error("These chips are too large. Remove some before sending.");
  if (
    content !== undefined &&
    byteSize(content) + size > OUTBOX_INPUT_MAX_BYTES - EVENT_RESERVE
  )
    throw new Error(
      "This message and its chips are too large to send together. Remove a chip or shorten the message.",
    );
  return [[MESSAGE_TOKENS_TAG, json]];
}

/** Chips a saved draft or queued message holds, checked against the limit
 * every build wrote with, so a row an older build saved stays readable,
 * editable and removable. Sending still checks the tighter limit. */
export function savedTokens(tokens: readonly unknown[]) {
  if (!tokens.length) return [];
  const known = checked(tokens);
  if (new TextEncoder().encode(JSON.stringify(known)).length > MAX_BYTES)
    throw new Error("These chips are too large.");
  return known;
}

/** A scheduled message's tags with its plugin chips' rows left out. Older
 * builds keep a scheduled message's chip tag when they replace its text, so
 * rows there could outlive the chip; labels and ids stay. The composer offers
 * no scheduling for a draft with plugin chips; this guards the rest. */
export function withoutChipContext(
  tags: readonly (readonly string[])[],
): string[][] {
  return tags.flatMap((tag) => {
    if (tag[0] !== MESSAGE_TOKENS_TAG) return [[...tag]];
    let tokens: unknown;
    try {
      tokens = JSON.parse(tag[1] ?? "");
    } catch {
      return [];
    }
    if (!Array.isArray(tokens)) return [];
    return [
      [
        MESSAGE_TOKENS_TAG,
        JSON.stringify(
          tokens.map((token) => {
            if (!token || typeof token !== "object") return token;
            const {
              context: _context,
              items: _items,
              ...rest
            } = token as Record<string, unknown>;
            return rest;
          }),
        ),
      ],
    ];
  });
}

// Undefined outside `signMessageTokens`: an edit made then keeps the
// message's current chips.
let signing: readonly ComposerToken[] | undefined;
/** Host composers and `ctx.conversation.publish` only: the first message
 * `send` or `reply` that `publish` makes synchronously carries these chips,
 * and a tag for each of `teams`. A send made while it is queued, such as by
 * an outbox subscriber, does not. The public message API cannot add them. */
export function signMessageTokens<T>(
  tokens: readonly ComposerToken[],
  publish: () => T,
  teams: readonly TeamMention[] = [],
): T {
  const previous = signing;
  signing = { tokens, teams };
  try {
    return publish();
  } finally {
    signing = previous;
  }
}
/** The tags for the chips `signMessageTokens` is publishing, if any, bound to
 * the message's final text. The first caller takes them. */
export function signedMessageTokenTags(content: string) {
  const tokens = signing ?? [];
  if (signing) signing = [];
  const tags = messageTokenTags(tokens);
  return tags.length
    ? [...tags, [MESSAGE_TOKENS_TEXT_TAG, tokensTextDigest(content)]]
    : tags;
}

/** Whether a message's chips still describe its text: no binding, from
 * builds before it, or exactly one that matches. */
export function chipsBound(event: {
  content: string;
  tags: readonly (readonly string[])[];
}) {
  const bound = event.tags.filter(([name]) => name === MESSAGE_TOKENS_TEXT_TAG);
  return (
    !bound.length ||
    (bound.length === 1 && bound[0]?.[1] === tokensTextDigest(event.content))
  );
}

/** Unknown versions are inert. Never recover chips from prose. Chips bound to
 * other text than the message's are dropped: an older build edited the text
 * and kept the tag. Chips with no binding, from builds before it, stay. */
export function readMessageTokens(event: {
  content: string;
  tags: readonly (readonly string[])[];
}): readonly ComposerToken[] {
  const { tags } = event;
  const found = tags.filter(([name]) => name === MESSAGE_TOKENS_TAG);
  if (!found.length || !chipsBound(event)) return [];
  const tag = found[0];
  if (
    found.length !== 1 ||
    tag?.length !== 2 ||
    typeof tag[1] !== "string" ||
    new TextEncoder().encode(tag[1]).length > MAX_BYTES
  )
    throw new Error("This message has invalid chips.");
  try {
    return checked(JSON.parse(tag[1]));
  } catch {
    throw new Error("This message has invalid chips.");
  }
}

/** Whether a host composer is signing a message's chips now, inside
 * `signMessageTokens`, even none. */
export function composerSigning() {
  return signing !== undefined;
}

/** The chip tags that keep `chips`, a message's current chips as its row
 * carries them, through an edit to `content`: every chip, as it is, bound
 * to the new text. An edit made outside the composer never removes chips;
 * one that no longer fits inline shows under the text. Chips that don't
 * parse, or no longer match their text, are already gone and stay gone. */
export function keptMessageTokenTags(
  content: string,
  chips: { content: string; tags: readonly (readonly string[])[] } | undefined,
) {
  if (!chips) return [];
  let tokens: readonly ComposerToken[];
  try {
    tokens = readMessageTokens(chips);
  } catch {
    return [];
  }
  const tags = messageTokenTags(tokens, content);
  return tags.length
    ? [...tags, [MESSAGE_TOKENS_TEXT_TAG, tokensTextDigest(content)]]
    : tags;
}

/** The spans of `text` its Markdown formats: emphasis, strong, strikethrough
 * and spoilers. All of it when it is past the parse limits. */
function formattedRanges(text: string) {
  const parsed = parseGfm(text);
  if (parsed.tooDeep) return [{ start: 0, end: text.length }];
  type Node = {
    type: string;
    children?: readonly Node[];
    position?: { start: { offset?: number }; end: { offset?: number } };
  };
  const ranges: { start: number; end: number }[] = [];
  const pending: Node[] = [parsed.tree as unknown as Node];
  while (pending.length) {
    const node = pending.pop();
    if (!node) continue;
    const start = node.position?.start.offset,
      end = node.position?.end.offset;
    if (
      ["emphasis", "strong", "delete"].includes(node.type) &&
      start !== undefined &&
      end !== undefined
    ) {
      ranges.push({ start, end });
      continue;
    }
    pending.push(...(node.children ?? []));
  }
  for (const [open, close] of spoilerSpans(text, spoilerDelimiters(text)))
    ranges.push({ start: open, end: close + 2 });
  return ranges;
}

/** Where in `text` each chip's label stands, as a chip comes back in an edit
 * or shows in a sent message: the one place one of its text forms names,
 * between word boundaries, clear of `blocked`, of bare URLs, which the
 * message draws as links, of formatting, which a chip can't carry, and of
 * the other chips. A chip
 * whose text is absent or ambiguous has no place, and stays text. `index` is
 * the chip's position in `tokens`. */
export function chipPlaces(
  text: string,
  tokens: readonly ComposerToken[],
  blocked: readonly { start: number; end: number }[],
) {
  const places: {
    start: number;
    end: number;
    token: ComposerToken;
    index: number;
  }[] = [];
  if (!tokens.length) return places;
  // Bare URLs, split out as a message's text renderer splits them.
  const urls: { start: number; end: number }[] = [];
  let offset = 0;
  for (const part of messageParts(text)) {
    if (linkPart(part)) urls.push({ start: offset, end: offset + part.length });
    offset += part.length;
  }
  const avoid = [...blocked, ...urls, ...formattedRanges(text)];
  tokens.forEach((value, index) => {
    const token = composerToken(value);
    if (!token) return;
    const found = new Map<string, { start: number; end: number }>();
    for (const form of chipTextForms(token))
      for (
        let at = text.indexOf(form);
        at >= 0;
        at = text.indexOf(form, at + 1)
      )
        found.set(`${at}:${at + form.length}`, {
          start: at,
          end: at + form.length,
        });
    // One form can hold another, as an escaped one holds its unescaped rest:
    // that is one place, not two. The text names one place only when the
    // widest match that starts first holds every other match.
    let only: { start: number; end: number } | undefined;
    for (const place of found.values())
      if (
        !only ||
        place.start < only.start ||
        (place.start === only.start && place.end > only.end)
      )
        only = place;
    if (!only) return;
    const outer = only;
    if (
      [...found.values()].some(
        (place) => place.start < outer.start || place.end > outer.end,
      )
    )
      return;
    const { start, end } = outer;
    const word = /[\p{L}\p{N}_]/u;
    if (word.test(text[start - 1] ?? "") || word.test(text[end] ?? "")) return;
    if (
      avoid.some((span) => start < span.end && end > span.start) ||
      places.some((place) => start < place.end && end > place.start)
    )
      return;
    places.push({ start, end, token, index });
  });
  return places;
}

const chipKey = (token: ComposerToken) =>
  JSON.stringify([
    token.kind,
    token.id,
    token.kind === "skill"
      ? token.target
      : token.kind === "plugin"
        ? token.owner
        : "",
  ]);

/** The plugin chips of `opened`, a message's chips when its edit opened,
 * that didn't come back as chips in `restored`: their label is said twice,
 * sits in code, a link, a bare URL or formatting, or was changed. The edit
 * shows them in a row under the editor, where the user can change or remove
 * them. Folder and skill chips carry no items and act on whoever the message
 * wakes, so one that couldn't come back isn't kept. */
export function unrestoredChips(
  opened: readonly ComposerToken[],
  restored: readonly ComposerToken[],
) {
  const back = new Set(restored.map(chipKey));
  return opened.filter(
    (token): token is Extract<ComposerToken, { kind: "plugin" }> =>
      token.kind === "plugin" && !back.has(chipKey(token)),
  );
}

/** The chips a draft's message signs. */
export function draftTokens(draft: Pick<MentionDraft, "document">) {
  return composerChips(readComposerSnapshot(draft.document)).map(
    (chip) => chip.token,
  );
}

/** The text a sent chip leaves in its message: its Markdown form at the
 * start of a line and within one, escaped where its label has punctuation,
 * and its plain source. */
export function chipTextForms(token: ComposerToken): readonly string[] {
  const source = composerTokenText(token);
  const markdown = (before: string) => {
    const chip = composerSchema.nodes.token.create({ source, semantic: token });
    const doc = composerSchema.node("doc", null, [
      composerSchema.node(
        "paragraph",
        null,
        before ? [composerSchema.text(before), chip] : [chip],
      ),
    ]);
    const text = composerMarkdown(projectComposerDocument(doc).draft);
    return text.startsWith(before) ? text.slice(before.length) : "";
  };
  return [...new Set([markdown(""), markdown("a "), source])].filter(Boolean);
}
