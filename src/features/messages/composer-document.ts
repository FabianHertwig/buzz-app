import {
  Fragment,
  Schema,
  Mark,
  Slice,
  type Node as EditorNode,
} from "prosemirror-model";
import { bulletList, orderedList, listItem } from "prosemirror-schema-list";
import { composerLinkUrl } from "./composer-link";
import { scanMarkdown } from "../relay/message-content";
import { DOCUMENT_DRAFT_LENGTH } from "../markdown/document-profile";
import type {
  MentionDraft,
  DraftGroup,
  MentionRecipient,
  DraftRecipient,
  GroupChip,
  PendingMention,
} from "./mention-draft";
import type { ComposerResource } from "../conversation/contracts";
import {
  chipLabel,
  composerToken,
  composerTokenText,
  foreignToken,
  type ComposerToken,
} from "./composer-token";

/** The document owns editable marks and exact source tokens. Unimplemented
 * Markdown stays source text, never round-trips through an HTML serializer. */
export const composerSchema = new Schema<
  | "doc"
  | "paragraph"
  | "heading"
  | "blockquote"
  | "code_block"
  | "markdown_table"
  | "markdown_image"
  | "bullet_list"
  | "ordered_list"
  | "list_item"
  | "text"
  | "hard_break"
  | "token",
  | "recipient"
  | "literal"
  | "link"
  | "code"
  | "spoiler"
  | "bold"
  | "italic"
  | "strike"
>({
  nodes: {
    doc: { content: "block+" },
    paragraph: {
      group: "block",
      content: "inline*",
      whitespace: "pre",
      toDOM: () => ["p", 0],
      parseDOM: [{ tag: "p" }, { tag: "div" }],
    },
    heading: {
      group: "block",
      content: "inline*",
      defining: true,
      attrs: {
        level: {
          default: 1,
          validate: (value) => {
            if (!Number.isInteger(value) || value < 1 || value > 6)
              throw new RangeError("Invalid heading level");
          },
        },
      },
      toDOM: (node) => [`h${node.attrs.level}`, 0],
      parseDOM: [1, 2, 3, 4, 5, 6].map((level) => ({
        tag: `h${level}`,
        attrs: { level },
      })),
    },
    blockquote: {
      group: "block",
      content: "block+",
      defining: true,
      toDOM: () => ["blockquote", 0],
      parseDOM: [{ tag: "blockquote" }],
    },
    code_block: {
      group: "block",
      content: "text*",
      marks: "recipient",
      code: true,
      defining: true,
      // The info string of a typed fence. Serialization emits it after the
      // opening fence; toolbar-created blocks have none. A corrupted persisted
      // draft fails doc.check() here instead of reaching the DOM attribute.
      attrs: { language: { default: null, validate: "string|null" } },
      toDOM: (node) => [
        "pre",
        { spellcheck: "false", "data-language": node.attrs.language },
        ["code", 0],
      ],
      parseDOM: [
        {
          tag: "pre",
          preserveWhitespace: "full",
          getAttrs: (element) => ({
            language: element.getAttribute("data-language"),
          }),
        },
      ],
    },
    markdown_table: {
      group: "block",
      isolating: true,
      attrs: { source: { validate: "string" } },
      leafText: (node) => node.attrs.source,
      toDOM: (node) => ["div", { contenteditable: "false" }, node.attrs.source],
    },
    markdown_image: {
      group: "inline",
      inline: true,
      atom: true,
      attrs: {
        source: { validate: "string" },
        url: { validate: "string" },
        alt: { validate: "string" },
        title: { default: null, validate: "string|null" },
      },
      leafText: (node) => node.attrs.source,
      toDOM: (node) => [
        "span",
        { contenteditable: "false" },
        node.attrs.source,
      ],
    },
    bullet_list: {
      ...bulletList,
      attrs: {
        ...bulletList.attrs,
        spread: { default: false, validate: "boolean" },
      },
      group: "block",
      content: "list_item+",
    },
    ordered_list: {
      ...orderedList,
      attrs: {
        ...orderedList.attrs,
        spread: { default: false, validate: "boolean" },
      },
      group: "block",
      content: "list_item+",
    },
    list_item: {
      ...listItem,
      attrs: {
        ...listItem.attrs,
        spread: { default: false, validate: "boolean" },
        checked: { default: null, validate: "boolean|null" },
      },
      content: "paragraph block*",
    },
    text: { group: "inline" },
    hard_break: {
      group: "inline",
      inline: true,
      selectable: false,
      leafText: () => "\n",
      toDOM: () => ["br"],
      parseDOM: [{ tag: "br" }],
    },
    token: {
      group: "inline",
      inline: true,
      atom: true,
      selectable: false,
      attrs: {
        source: {},
        recipient: { default: null },
        /** `{ name, members }`: one chip for a saved team. `source` is
         * `@name`, `recipient` stays null, and each member is notified. A
         * saved draft keeps it as its members' chips; see `splitTeams`. */
        team: { default: null },
        /** A person named with `@.`: a reference, never a recipient. Kept apart
         * from `recipient` so a build without quiet mentions, which drops
         * attributes it doesn't know, reads the chip as its plain text. */
        reference: { default: null },
        /** A recipient a set suggested, as a saved draft keeps it; an open one
         * has it as an `automatic` `recipient`. Kept apart for the same reason
         * as `reference`: an earlier build must not notify it as the viewer's
         * own. See `setAsideSuggestions`. */
        suggestion: { default: null },
        /** Host-owned `{ uri, label }`; valid only while `source` is its link. */
        resource: { default: null },
        /** A `ComposerToken` whose label is `source`; never a recipient. */
        semantic: { default: null },
        /** `{ id, name }` while the host resolves a mention Space committed
         * before the chooser could decide. Never persists past the editor. */
        pending: { default: null },
        /** `{ id, handle }` of a mentionable group chosen in the editor,
         * whose `source` is `@handle`. Builds without group mentions drop
         * the unknown attribute when they read a saved draft, leaving the
         * text. */
        group: { default: null },
        editAsText: { default: false },
      },
      leafText: (node) => node.attrs.source,
      toDOM: (node) => [
        "span",
        { "data-source": node.attrs.source, contenteditable: "false" },
        node.attrs.source,
      ],
      parseDOM: [
        {
          tag: "span[data-source]",
          getAttrs: (element) => ({
            source: element.getAttribute("data-source"),
          }),
        },
      ],
    },
  },
  marks: {
    recipient: {
      attrs: {
        pubkey: {},
        name: {},
        explicit: { default: null },
        agent: { default: null },
        automatic: { default: null },
        seeded: { default: null },
      },
      inclusive: false,
      toDOM: () => ["span", { spellcheck: "false" }, 0],
    },
    literal: { inclusive: false, toDOM: () => ["span", 0] },
    link: {
      attrs: {
        href: {
          validate: (value) => {
            if (typeof value !== "string" || !composerLinkUrl(value))
              throw new RangeError("Invalid link");
          },
        },
      },
      inclusive: false,
      toDOM: (mark) => ["a", { href: composerLinkUrl(mark.attrs.href) }, 0],
      parseDOM: [
        {
          tag: "a[href]",
          getAttrs: (element) => {
            const href = composerLinkUrl(element.getAttribute("href") ?? "");
            return href ? { href } : false;
          },
        },
      ],
    },
    code: {
      code: true,
      inclusive: false,
      excludes: "bold italic strike link",
      toDOM: () => ["code", { spellcheck: "false" }, 0],
      parseDOM: [{ tag: "code" }],
    },
    spoiler: {
      toDOM: () => ["span", { "data-spoiler": "" }, 0],
      parseDOM: [{ tag: "span[data-spoiler]" }],
    },
    bold: {
      toDOM: () => ["strong", 0],
      parseDOM: [{ tag: "strong" }, { tag: "b" }],
    },
    italic: { toDOM: () => ["em", 0], parseDOM: [{ tag: "em" }, { tag: "i" }] },
    strike: {
      toDOM: () => ["s", 0],
      parseDOM: [{ tag: "s" }, { tag: "del" }, { tag: "strike" }],
    },
  },
});

/** A well-formed group chip: a channel id and a group handle. */
export function groupChip(value: unknown): GroupChip | undefined {
  if (!value || typeof value !== "object") return;
  const { id, handle } = value as Record<string, unknown>;
  return typeof id === "string" &&
    /^[0-9A-Za-z_-]{1,128}$/.test(id) &&
    typeof handle === "string" &&
    /^[a-z0-9-]{1,64}$/.test(handle)
    ? { id, handle }
    : undefined;
}

export type SourceToken = { start: number; end: number; editAsText?: boolean };
export type SourceRange = { start: number; end: number };

/** Source ranges the editor must not format: existing Markdown code, images,
 * definitions and HTML stay literal text. */
export function markdownRanges(text: string) {
  const { tree, tooDeep } = scanMarkdown(text);
  const literal: SourceRange[] = [];
  if (tooDeep) return { literal: [{ start: 0, end: text.length }] };
  const pending = [tree];
  while (pending.length) {
    const node = pending.pop();
    if (!node) continue;
    const start = node.position?.start.offset,
      end = node.position?.end.offset;
    if (start === undefined || end === undefined) continue;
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
      literal.push({ start, end });
      continue;
    }
    pending.push(...(node.children ?? []));
  }
  return { literal };
}

export type ComposerTeam = Readonly<{
  name: string;
  members: readonly MentionRecipient[];
}>;
const memberKey = /^[0-9a-f]{64}$/;
/** A team chip's attribute as the editor may trust it: a name its `source`
 * is `@name` of, and 1 to 32 distinct, well-formed members. Anything else is
 * prose. */
export function composerTeam(value: unknown, source: unknown) {
  if (!value || typeof value !== "object") return null;
  const { name, members } = value as Record<string, unknown>;
  if (
    !chipLabel(name) ||
    source !== `@${name}` ||
    !Array.isArray(members) ||
    !members.length ||
    members.length > 32 ||
    members.some(
      (member) =>
        !member ||
        typeof member.pubkey !== "string" ||
        !memberKey.test(member.pubkey) ||
        typeof member.name !== "string" ||
        !member.name.trim(),
    ) ||
    new Set(members.map((member) => member.pubkey)).size < members.length
  )
    return null;
  return value as ComposerTeam;
}
/** The team a copied chip says it is; anyone can write one, so paste vets it. */
export function readCopiedTeam(copied: string | null) {
  try {
    const team = JSON.parse(copied ?? "");
    return composerTeam(team, `@${team?.name}`);
  } catch {
    return null;
  }
}
/** `team` with only the members `keep` admits: itself when it loses none,
 * `null` when none are left. */
export function teamKeeping(
  team: ComposerTeam,
  keep: (pubkey: string) => boolean,
) {
  const members = team.members.filter((member) => keep(member.pubkey));
  if (members.length === team.members.length) return team;
  return members.length ? { name: team.name, members } : null;
}
/** A member chip's mark in a saved draft: which team it is one of, and how
 * many members that team has, so the list is stored once, not per member. */
const savedTeam = (value: unknown) => {
  if (!value || typeof value !== "object") return;
  const { name, size } = value as Record<string, unknown>;
  return chipLabel(name) &&
    Number.isInteger(size) &&
    (size as number) >= 1 &&
    (size as number) <= 32
    ? { name, size: size as number }
    : undefined;
};
/** `doc` with each team chip as its members' chips, a space between, as a
 * draft saves it. A build without teams reads them as one chip per member,
 * each still picked, as the team's were. */
export function splitTeams(doc: EditorNode) {
  const chips: { from: number; to: number; node: EditorNode }[] = [];
  doc.descendants((node, from) => {
    if (
      node.type.name === "token" &&
      composerTeam(node.attrs.team, node.attrs.source)
    )
      chips.push({ from, to: from + node.nodeSize, node });
  });
  return chips.reduceRight((next, { from, to, node }) => {
    const { name, members }: ComposerTeam = node.attrs.team;
    const size = members.length;
    return next.replace(
      from,
      to,
      new Slice(
        Fragment.from(
          members.flatMap((member, index) => [
            ...(index ? [composerSchema.text(" ", node.marks)] : []),
            composerSchema.nodes.token.create(
              {
                source: `@${member.name}`,
                recipient: member,
                team: { name, size },
                editAsText: false,
              },
              null,
              node.marks,
            ),
          ]),
        ),
        0,
        0,
      ),
    );
  }, doc);
}
/** The team chip a saved run of member chips at `index` of `parent` stands
 * for, and the index after it. A run that no longer matches stays its
 * members' chips. */
function teamRun(parent: EditorNode, index: number) {
  const first = parent.child(index);
  const saved = first.type.name === "token" && savedTeam(first.attrs.team);
  if (!saved) return;
  const members: MentionRecipient[] = [];
  for (let i = 0; i < saved.size; i++) {
    const chip = parent.maybeChild(index + i * 2);
    const space = i ? parent.maybeChild(index + i * 2 - 1) : undefined;
    const kept = chip && savedTeam(chip.attrs.team);
    const recipient = chip?.attrs.recipient as MentionRecipient | null;
    if (
      chip?.type.name !== "token" ||
      !kept ||
      kept.name !== saved.name ||
      kept.size !== saved.size ||
      !recipient ||
      chip.attrs.source !== `@${recipient.name}` ||
      !Mark.sameSet(chip.marks, first.marks) ||
      (i > 0 &&
        (space?.text !== " " || !Mark.sameSet(space.marks, first.marks)))
    )
      return;
    members.push(recipient);
  }
  const team = composerTeam({ name: saved.name, members }, `@${saved.name}`);
  if (!team) return;
  return {
    chip: composerSchema.nodes.token.create(
      { source: `@${team.name}`, team, editAsText: false },
      null,
      first.marks,
    ),
    next: index + saved.size * 2 - 1,
  };
}
/** `doc` with each saved run of member chips one team chip again. */
function regroupTeams(node: EditorNode): EditorNode {
  if (node.isLeaf) return node;
  const children: EditorNode[] = [];
  for (let index = 0; index < node.childCount; ) {
    const run = node.inlineContent ? teamRun(node, index) : undefined;
    if (run) {
      children.push(run.chip);
      index = run.next;
      continue;
    }
    const child = node.child(index++);
    children.push(
      child.isInline
        ? child.type.name === "token" &&
          child.attrs.team &&
          savedTeam(child.attrs.team)
          ? child.type.create({ ...child.attrs, team: null }, null, child.marks)
          : child
        : regroupTeams(child),
    );
  }
  return node.copy(Fragment.fromArray(children));
}
/** `doc` as a draft saves it: a suggested tag keeps its text, but whom it
 * notifies moves where a build without suggestions doesn't look. Edited as
 * text, it is saved as its chip; in code, which holds none, as text alone. */
function setAsideSuggestions(node: EditorNode): EditorNode {
  if (node.isLeaf) return node;
  return node.copy(
    mapChildren(node, (child) => {
      const mark = composerSchema.marks.recipient.isInSet(child.marks);
      const recipient =
        child.type.name === "token" ? child.attrs.recipient : mark?.attrs;
      if (recipient?.automatic !== true) return setAsideSuggestions(child);
      const marks = mark ? mark.removeFromSet(child.marks) : child.marks;
      if (child.type.name === "token")
        return child.type.create(
          { ...child.attrs, recipient: null, suggestion: recipient },
          null,
          marks,
        );
      return node.type.spec.code || child.text !== `@${recipient.name}`
        ? child.mark(marks)
        : composerSchema.nodes.token.create(
            { source: child.text, suggestion: recipient },
            null,
            marks,
          );
    }),
  );
}
/** `doc` with each saved suggestion a suggested recipient again. */
function restoreSuggestions(node: EditorNode): EditorNode {
  if (node.isLeaf) {
    if (node.type.name !== "token" || !node.attrs.suggestion) return node;
    const { pubkey, name, agent } = node.attrs.suggestion;
    const valid =
      !node.attrs.recipient &&
      typeof pubkey === "string" &&
      /^[0-9a-f]{64}$/.test(pubkey) &&
      typeof name === "string" &&
      node.attrs.source === `@${name}`;
    return node.type.create(
      {
        ...node.attrs,
        suggestion: null,
        ...(valid
          ? {
              recipient: {
                pubkey,
                name,
                ...(agent === true ? { agent } : {}),
                automatic: true,
              },
            }
          : {}),
      },
      null,
      node.marks,
    );
  }
  return node.copy(mapChildren(node, restoreSuggestions));
}
function mapChildren(node: EditorNode, map: (child: EditorNode) => EditorNode) {
  const children: EditorNode[] = [];
  node.forEach((child) => {
    children.push(map(child));
  });
  return Fragment.fromArray(children);
}
/** A source token's mention attributes from the draft's recipients on its
 * range: a team when they name one, else the one recipient. */
export function tokenRecipients(
  recipients: readonly DraftRecipient[],
  source: string,
  range: { start: number; end: number },
) {
  const on = recipients.filter(
    (item) => item.start === range.start && item.end === range.end,
  );
  const name = on.find((item) => item.team !== undefined)?.team;
  if (name === undefined) return { recipient: on[0] ?? null, team: null };
  return {
    recipient: null,
    team: composerTeam(
      {
        name,
        members: [
          ...new Map(
            on
              .filter((item) => item.team === name)
              .map(({ pubkey, name, explicit, agent }) => [
                pubkey,
                {
                  pubkey,
                  name,
                  ...(explicit ? { explicit } : {}),
                  ...(agent ? { agent } : {}),
                },
              ]),
          ).values(),
        ],
      },
      source,
    ),
  };
}
/** Draft text stays the editing/completion coordinate space. Formatting metadata
 * is local authoring state; message publication serializes it separately. */
export function readComposerDocument(
  draft: MentionDraft,
  tokens: readonly SourceToken[],
  mode: "chat" | "document" = "chat",
) {
  const nodes: EditorNode[] = [];
  const restored = readComposerSnapshot(draft.document, mode);
  if (restored) {
    // Mention provenance is explicit metadata, never inferred from matching text.
    const source = projectComposerDocument(restored);
    const content = (node: EditorNode, position: number): EditorNode => {
      const start = source.source(position),
        end = source.source(position + node.nodeSize);
      const valid = (
        identity: { pubkey: string; name: string },
        list: readonly DraftRecipient[] = draft.recipients,
      ) =>
        list.some(
          (item) =>
            item.pubkey === identity.pubkey &&
            item.name === identity.name &&
            item.start <= start &&
            item.end >= end,
        );
      /** Every member of a team, on this span, under the team's name. */
      const validTeam = (value: unknown, text: string) => {
        const team = composerTeam(value, text);
        return team?.members.every((member) =>
          draft.recipients.some(
            (item) =>
              item.pubkey === member.pubkey &&
              item.name === member.name &&
              item.team === team.name &&
              item.start <= start &&
              item.end >= end,
          ),
        )
          ? team
          : null;
      };
      const marks = node.marks.filter(
        (mark) =>
          mark.type !== composerSchema.marks.recipient ||
          valid(mark.attrs as { pubkey: string; name: string }),
      );
      const group = groupChip(node.attrs.group);
      if (node.isText) return node.mark(marks);
      if (node.type.name === "token") {
        // The resolver died with the previous editor; the typed text stands.
        if (node.attrs.pending)
          return composerSchema.text(node.attrs.source, marks);
        // A newer build's chip stays the literal text it stood for.
        if (foreignToken(node.attrs.semantic))
          return composerSchema.text(
            node.attrs.source,
            composerSchema.marks.literal.create().addToSet(marks),
          );
        const resource = composerResource(node.attrs.resource);
        const semantic = composerToken(node.attrs.semantic);
        const team = validTeam(node.attrs.team, node.attrs.source);
        return node.type.create(
          {
            ...node.attrs,
            semantic:
              semantic && composerTokenText(semantic) === node.attrs.source
                ? semantic
                : null,
            recipient:
              !team && node.attrs.recipient && valid(node.attrs.recipient)
                ? node.attrs.recipient
                : null,
            team,
            reference:
              !team &&
              node.attrs.reference &&
              valid(node.attrs.reference, draft.quiet ?? [])
                ? node.attrs.reference
                : null,
            group:
              group &&
              !team &&
              !node.attrs.recipient &&
              draft.groups?.some(
                (item) =>
                  item.id === group.id &&
                  item.handle === group.handle &&
                  item.start === start &&
                  item.end === end,
              )
                ? group
                : null,
            resource:
              resource &&
              resource.source === node.attrs.source &&
              !resourceBlockingMarks().some((type) => type.isInSet(marks))
                ? resource.resource
                : null,
          },
          null,
          marks,
        );
      }
      const children: EditorNode[] = [];
      node.forEach((child, offset) => {
        children.push(content(child, position + 1 + offset));
      });
      return node.type.create(node.attrs, children, marks);
    };
    return demoteBrokenResources(content(restored, -1));
  }
  const points = [
    ...new Set([
      0,
      draft.text.length,
      ...tokens.flatMap((token) => [token.start, token.end]),
    ]),
  ].sort((a, b) => a - b);
  let offset = 0;
  while (offset < draft.text.length) {
    const token = tokens.find((token) => token.start === offset);
    if (token) {
      const source = draft.text.slice(token.start, token.end);
      const recipients = tokenRecipients(draft.recipients, source, token);
      nodes.push(
        composerSchema.nodes.token.create({
          source,
          editAsText: !!token.editAsText,
          ...recipients,
          reference:
            !recipients.recipient && !recipients.team
              ? (draft.quiet?.find(
                  (item) =>
                    item.start === token.start && item.end === token.end,
                ) ?? null)
              : null,
        }),
      );
      offset = token.end;
    } else {
      const end = points.find((point) => point > offset) ?? draft.text.length;
      nodes.push(composerSchema.text(draft.text.slice(offset, end)));
      offset = end;
    }
  }
  return composerSchema.nodes.doc.create(
    null,
    composerSchema.nodes.paragraph.create(null, nodes),
  );
}

/** Resource tokens whose source no longer parses as exactly their own link in
 * the surrounding Markdown (e.g. after `!`, inside backticks, or under a mark). */
export function brokenResources(
  doc: EditorNode,
  source = projectComposerDocument(doc),
) {
  const resources = source.tokens.filter((token) => token.node.attrs.resource);
  if (!resources.length) return [];
  const { links, tooDeep } = scanMarkdown(
    composerMarkdownContext(doc, source).text,
  );
  return resources.filter(
    (token) =>
      tooDeep ||
      resourceBlockingMarks().some((type) => type.isInSet(token.node.marks)) ||
      !links.some(
        (link) =>
          link.type === "link" &&
          link.position?.start.offset === token.start &&
          link.position.end.offset === token.end,
      ),
  );
}

/** Like mention provenance, a resource that would not be sent as its link
 * becomes the ordinary source text that will actually be sent. */
export function demoteBrokenResources(doc: EditorNode) {
  for (const token of brokenResources(doc).reverse())
    doc = doc.replace(
      token.from,
      token.to,
      new Slice(
        Fragment.from(
          composerSchema.text(token.node.attrs.source, token.node.marks),
        ),
        0,
        0,
      ),
    );
  return doc;
}

/** Marks under which a resource token's source is not sent as its link. */
export const resourceBlockingMarks = () => {
  const { code, link, literal, recipient } = composerSchema.marks;
  return [code, link, literal, recipient];
};

/** A resource is sent as exactly `source`: one inline Markdown link whose text is
 * the escaped, single-line label (at most 120 code points) and whose destination
 * is the unchanged, navigation-safe URI. Anything else is rejected. */
export function composerResource(
  value: unknown,
): { resource: ComposerResource; source: string } | undefined {
  if (!value || typeof value !== "object") return;
  const { uri, label } = value as Record<string, unknown>;
  if (typeof uri !== "string" || typeof label !== "string") return;
  const text = [
    ...label.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069\s]+/gu, " ").trim(),
  ]
    .slice(0, 120)
    .join("")
    .trimEnd();
  if (!text || composerLinkUrl(uri) !== uri) return;
  const source = `[${text.replace(/[\\`[\]*_~<>&|]/g, "\\$&")}](${uri})`;
  const { tree } = scanMarkdown(source);
  const link = tree.children?.length === 1 ? tree.children[0] : undefined;
  if (
    link?.children?.length !== 1 ||
    link.children[0]?.type !== "link" ||
    link.children[0].url !== uri ||
    link.children[0].position?.end.offset !== source.length
  )
    return;
  return { resource: { uri, label: text }, source };
}

/** Semantic chips and their text spans. Host-internal: `MentionDraft`, which
 * plugins see, never carries them. */
export function composerChips(doc: EditorNode | undefined) {
  const chips: Readonly<{
    token: ComposerToken;
    start: number;
    end: number;
  }>[] = [];
  for (const { node, start, end } of doc
    ? projectComposerDocument(doc).tokens
    : []) {
    const token = composerToken(node.attrs.semantic);
    if (token) chips.push({ token, start, end });
  }
  return chips;
}

/** Document positions, editable text offsets, and serialized Markdown offsets
 * are distinct. No generated Markdown delimiter enters this map. */
export function projectComposerDocument(doc: EditorNode) {
  // A node is immutable, so one keystroke's several readers share a projection.
  const cached = projections.get(doc);
  if (cached) return cached;
  const projection = project(doc);
  projections.set(doc, projection);
  return projection;
}
const projections = new WeakMap<EditorNode, ReturnType<typeof project>>();

function project(doc: EditorNode) {
  let text = "";
  let hasBlock = false;
  let teamed = false;
  const positions = new Array<number>(doc.content.size + 1).fill(0);
  const recipients: DraftRecipient[] = [];
  const quiet: DraftRecipient[] = [];
  const groups: DraftGroup[] = [];
  const pending: PendingMention[] = [];
  const carets: number[] = [];
  const blocks: { from: number; to: number; start: number; code: boolean }[] =
    [];
  const tokens: (SourceToken & {
    from: number;
    to: number;
    node: EditorNode;
  })[] = [];
  const tables: {
    from: number;
    to: number;
    start: number;
    end: number;
    node: EditorNode;
  }[] = [];
  doc.descendants((node, position) => {
    if (node.isTextblock || node.type.name === "markdown_table") {
      if (hasBlock) text += "\n";
      hasBlock = true;
      positions[position] = text.length;
      if (node.type.name === "markdown_table") {
        const start = text.length;
        text += node.attrs.source;
        const to = position + node.nodeSize;
        positions[to] = text.length;
        tables.push({ from: position, to, start, end: text.length, node });
        return false;
      }
      positions[position + 1] = text.length;
      carets.push(position + 1);
      blocks.push({
        from: position + 1,
        to: position + node.nodeSize - 1,
        start: text.length,
        code: !!node.type.spec.code,
      });
      return;
    }
    if (!node.isInline) return;
    const start = text.length;
    const content: string = node.isText
      ? node.textContent
      : node.type.name === "hard_break"
        ? "\n"
        : node.attrs.source;
    positions[position] = start;
    text += content;
    if (node.isText)
      for (let i = 0; i <= content.length; i++) {
        positions[position + i] = start + i;
        carets.push(position + i);
      }
    else {
      positions[position + node.nodeSize] = text.length;
      carets.push(position, position + node.nodeSize);
    }
    const identity = composerSchema.marks.recipient.isInSet(node.marks);
    if (identity) {
      const previous = recipients.at(-1);
      if (
        previous?.end === start &&
        previous.pubkey === identity.attrs.pubkey &&
        !!previous.explicit === (identity.attrs.explicit === true) &&
        !!previous.agent === (identity.attrs.agent === true) &&
        !!previous.automatic === (identity.attrs.automatic === true) &&
        !!previous.seeded === (identity.attrs.seeded === true)
      )
        recipients[recipients.length - 1] = { ...previous, end: text.length };
      else
        recipients.push({
          pubkey: identity.attrs.pubkey,
          name: identity.attrs.name,
          ...(identity.attrs.explicit === true ? { explicit: true } : {}),
          ...(identity.attrs.agent === true ? { agent: true } : {}),
          ...(identity.attrs.automatic === true ? { automatic: true } : {}),
          ...(identity.attrs.seeded === true ? { seeded: true } : {}),
          start,
          end: text.length,
        });
    }
    if (node.type.name === "token") {
      tokens.push({
        start,
        end: text.length,
        from: position,
        to: position + node.nodeSize,
        node,
        editAsText: node.attrs.editAsText,
      });
      const team = composerTeam(node.attrs.team, node.attrs.source);
      teamed ||= !!team;
      if (team)
        for (const { pubkey, name, explicit, agent } of team.members)
          recipients.push({
            pubkey,
            name,
            team: team.name,
            ...(explicit === true ? { explicit: true as const } : {}),
            ...(agent === true ? { agent: true as const } : {}),
            start,
            end: text.length,
          });
      else if (node.attrs.recipient)
        recipients.push({ ...node.attrs.recipient, start, end: text.length });
      else if (node.attrs.reference)
        quiet.push({
          ...node.attrs.reference,
          quiet: true,
          start,
          end: text.length,
        });
      const group = groupChip(node.attrs.group);
      if (group) groups.push({ ...group, start, end: text.length });
      if (node.attrs.pending)
        pending.push({ ...node.attrs.pending, start, end: text.length });
    }
  });
  for (let i = 1; i < positions.length; i++)
    positions[i] = Math.max(positions[i] ?? 0, positions[i - 1] ?? 0);
  positions[positions.length - 1] = text.length;
  const saved = teamed ? splitTeams(doc) : doc;
  return {
    draft: {
      text,
      recipients,
      ...(quiet.length ? { quiet } : {}),
      ...(groups.length ? { groups } : {}),
      ...(pending.length ? { pending } : {}),
      document: {
        version: 1,
        content: (recipients.some((person) => person.automatic)
          ? setAsideSuggestions(saved)
          : saved
        ).toJSON(),
      },
    } satisfies MentionDraft,
    positions,
    tokens,
    tables,
    blocks,
    source(position: number) {
      return (
        positions[Math.max(0, Math.min(position, positions.length - 1))] ??
        text.length
      );
    },
    position(offset: number, bias = 1) {
      offset = Math.max(0, Math.min(offset, text.length));
      // Carets are in document order and their offsets never decrease, so
      // binary search finds the first caret at or after the offset; every
      // decoration resolves its range here on each keystroke.
      let low = 0,
        high = carets.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if ((positions[carets[middle] ?? 0] ?? text.length) < offset)
          low = middle + 1;
        else high = middle;
      }
      const position = carets[low];
      if (position === undefined) return carets.at(-1) ?? 1;
      return (positions[position] ?? text.length) > offset && bias < 0
        ? (carets[low - 1] ?? position)
        : position;
    },
  };
}

/** Already-rich content is not Markdown syntax. Preserve UTF-16 offsets and
 * line breaks so raw prose can use the parser without borrowing rich delimiters. */
export function composerMarkdownContext(
  doc: EditorNode,
  source = projectComposerDocument(doc),
) {
  let text = source.draft.text;
  const protectedRanges: SourceRange[] = [];
  const mask = (from: number, to: number) => {
    const start = source.source(from),
      end = source.source(to);
    protectedRanges.push({ start, end });
    text =
      text.slice(0, start) +
      text.slice(start, end).replace(/[^\r\n]/g, "x") +
      text.slice(end);
  };
  doc.descendants((node, position) => {
    if (node.type.name === "markdown_table") {
      mask(position, position + node.nodeSize);
      return false;
    }
    if (node.isTextblock && node.type.spec.code) {
      mask(position + 1, position + node.nodeSize - 1);
      return false;
    }
    if (
      node.type.name === "markdown_image" ||
      (node.isInline &&
        (["code", "link", "literal"] as const).some((name) =>
          composerSchema.marks[name].isInSet(node.marks),
        ))
    )
      mask(position, position + node.nodeSize);
  });
  return { text, protected: protectedRanges };
}

/** Local persistence envelope. The schema, not parallel mark ranges, owns shape. */
export function readComposerSnapshot(
  value: unknown,
  mode: "chat" | "document" = "chat",
): EditorNode | undefined {
  // Snapshots are never mutated, and validation plus parsing is O(draft).
  const cache = snapshots[mode];
  if (typeof value !== "object" || !value) return;
  if (!cache.has(value)) cache.set(value, read(value, mode));
  return cache.get(value);
}
const snapshots = {
  chat: new WeakMap<object, EditorNode | undefined>(),
  document: new WeakMap<object, EditorNode | undefined>(),
};

function read(
  value: unknown,
  mode: "chat" | "document",
): EditorNode | undefined {
  if (
    !value ||
    typeof value !== "object" ||
    !("version" in value) ||
    value.version !== 1 ||
    !("content" in value)
  )
    return;
  const pending = [{ node: value.content, depth: 0 }];
  const limit = mode === "document" ? DOCUMENT_DRAFT_LENGTH : 16000;
  let count = 0,
    length = 0;
  while (pending.length) {
    const item = pending.pop();
    if (!item) break;
    if (
      ++count > limit * 2 + 1 ||
      item.depth > 100 ||
      !item.node ||
      typeof item.node !== "object"
    )
      return;
    const node = item.node as Record<string, unknown>;
    if (typeof node.type !== "string" || !composerSchema.nodes[node.type])
      return;
    if (
      mode === "chat" &&
      (node.type === "heading" ||
        node.type === "markdown_table" ||
        node.type === "markdown_image")
    )
      return;
    if (node.type === "text") {
      if (typeof node.text !== "string") return;
      length += node.text.length;
    }
    if (
      node.type === "token" ||
      node.type === "markdown_table" ||
      node.type === "markdown_image"
    ) {
      if (
        !node.attrs ||
        typeof node.attrs !== "object" ||
        !("source" in node.attrs) ||
        typeof node.attrs.source !== "string"
      )
        return;
      length += node.attrs.source.length;
      if (
        node.type === "token" &&
        "semantic" in node.attrs &&
        node.attrs.semantic !== null
      ) {
        const token = composerToken(node.attrs.semantic);
        if (
          (token
            ? composerTokenText(token) !== node.attrs.source
            : !foreignToken(node.attrs.semantic) || !node.attrs.source) ||
          ("recipient" in node.attrs && node.attrs.recipient) ||
          ("team" in node.attrs && node.attrs.team) ||
          ("reference" in node.attrs && node.attrs.reference) ||
          ("suggestion" in node.attrs && node.attrs.suggestion) ||
          ("group" in node.attrs && node.attrs.group) ||
          ("resource" in node.attrs && node.attrs.resource) ||
          ("pending" in node.attrs && node.attrs.pending)
        )
          return;
      }
    }
    if (length > limit) return;
    if (node.content !== undefined) {
      if (!Array.isArray(node.content)) return;
      for (const child of node.content)
        pending.push({ node: child, depth: item.depth + 1 });
    }
  }
  try {
    const doc = regroupTeams(
      restoreSuggestions(composerSchema.nodeFromJSON(value.content)),
    );
    if (doc.type !== composerSchema.nodes.doc) return;
    doc.check();
    return doc;
  } catch {
    return;
  }
}
