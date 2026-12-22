import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmStrikethrough } from "micromark-extension-gfm-strikethrough";
import { gfmStrikethroughFromMarkdown } from "mdast-util-gfm-strikethrough";
import { gfmTable } from "micromark-extension-gfm-table";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmTaskListItem } from "micromark-extension-gfm-task-list-item";
import { gfmTaskListItemFromMarkdown } from "mdast-util-gfm-task-list-item";
import type { Mark, MarkType, Node as EditorNode } from "prosemirror-model";
import type {
  Heading,
  Link,
  ListItem,
  Paragraph,
  RootContent,
  Text,
} from "mdast";
import { TextSelection, type Transaction } from "prosemirror-state";
import {
  composerMarkdownContext,
  composerSchema as schema,
  projectComposerDocument,
  readComposerSnapshot,
} from "./composer-document";
import { composerLinkUrl } from "./composer-link";
import { mentionDraft, type MentionDraft } from "./mention-draft";
import {
  composerMarkdown,
  EMPTY_TASK_LABEL,
  type ComposerMarkdownMode,
} from "./composer-markdown";
import { safeMessageUrl, scanMarkdown } from "../relay/message-content";
import {
  DOCUMENT_DRAFT_LENGTH,
  DOCUMENT_MARKDOWN_LENGTH,
  fitsDocumentRenderBudget,
} from "../markdown/document-profile";
import { MARKDOWN_IMAGE_LIMIT } from "../markdown/image-options";

const inlineMarks: ReadonlyMap<string, MarkType> = new Map([
  ["strong", schema.marks.bold],
  ["emphasis", schema.marks.italic],
  ["delete", schema.marks.strike],
]);

// Link labels serialize as escaped text. Keep the whole source link when a
// label needs syntax that the link mark cannot represent (code or images).
const linkLabel = (node: RootContent): boolean =>
  node.type === "text" ||
  node.type === "break" ||
  (inlineMarks.has(node.type) &&
    "children" in node &&
    node.children.every(linkLabel));

const editableLink = (node: RootContent): node is Link =>
  node.type === "link" &&
  !!composerLinkUrl(node.url) &&
  node.title == null &&
  node.children.length > 0 &&
  node.children.every(linkLabel);

const text = (value: string, marks: readonly Mark[] = []) =>
  value ? [schema.text(value, marks)] : [];

const SPOILER = "||";

// Escaped and code text never hides anything.
const holdsSpoilerDelimiters = (node: EditorNode) =>
  node.textContent.includes(SPOILER) &&
  !node.marks.some(
    (mark) =>
      mark.type === schema.marks.code || mark.type === schema.marks.literal,
  );

/** Chat sends a spoiler mark as `||text||`. Pair those delimiters in a
 * paragraph's text back into the mark, as the timeline pairs them. */
function spoilers(nodes: readonly EditorNode[]): EditorNode[] {
  const spoiler = schema.marks.spoiler.create();
  const output: EditorNode[] = [];
  let hidden = false;
  const add = (node: EditorNode) =>
    output.push(hidden ? node.mark(spoiler.addToSet(node.marks)) : node);
  for (const node of nodes) {
    if (!node.isText || !holdsSpoilerDelimiters(node)) {
      add(node);
      continue;
    }
    node.textContent.split(SPOILER).forEach((value, index) => {
      if (index) hidden = !hidden;
      text(value, node.marks).forEach(add);
    });
  }
  return hidden ? [...nodes] : output;
}

/** Editor nodes for the Markdown tree of one source. Chat keeps line breaks,
 * links and the blocks its composer does not format as typed source, the way
 * that composer holds them. */
class DraftReader {
  #remainingImages: number;
  readonly #chat: boolean;

  constructor(
    private readonly markdown: string,
    renderImages: boolean,
    mode: ComposerMarkdownMode,
  ) {
    this.#remainingImages = renderImages ? MARKDOWN_IMAGE_LIMIT : 0;
    this.#chat = mode === "chat";
  }

  raw(node: RootContent) {
    return this.markdown.slice(
      node.position?.start.offset ?? 0,
      node.position?.end.offset ?? 0,
    );
  }

  inline(
    node: RootContent,
    marks: readonly Mark[] = [],
    previewImages = true,
  ): EditorNode[] {
    if (node.type === "text") return this.text(node, marks);
    if (node.type === "inlineCode")
      return marks.length
        ? text(this.raw(node), marks)
        : text(node.value, [schema.marks.code.create()]);
    if (node.type === "break")
      return [schema.nodes.hard_break.create(null, null, marks)];
    const image = previewImages && this.imagePreview(node, marks);
    if (image) return [image];
    const mark = inlineMarks.get(node.type);
    if (mark && "children" in node)
      return node.children.flatMap((child) =>
        this.inline(child, mark.create().addToSet(marks), previewImages),
      );
    if (!this.#chat && editableLink(node))
      return node.children.flatMap((child) =>
        this.inline(
          child,
          [...marks, schema.marks.link.create({ href: node.url })],
          previewImages,
        ),
      );
    return text(this.raw(node), marks);
  }

  /** A document holds decoded text, marked literal where escapes or entities
   * made it differ from its source. Chat holds text as it was typed, the way
   * its composer holds authored Markdown, so saving it writes the same escapes
   * and entities. Its source still holds the quote and list prefixes of its
   * continuation lines, which the composer does not. */
  text(node: Text, marks: readonly Mark[]) {
    if (this.#chat) return text(this.typed(node), marks);
    const source = this.raw(node);
    return text(
      node.value.replace(/\n/g, " "),
      source === node.value ? marks : [...marks, schema.marks.literal.create()],
    );
  }

  typed(node: Text) {
    return this.raw(node).replace(/\n[ \t>]*/g, "\n");
  }

  /** Serializing marked text decodes its escapes and entities, so chat keeps
   * a paragraph as source when its marked text has any. Spoilers are paired
   * after this, so any text in a paragraph with a delimiter may be marked. */
  escapedInMark(node: RootContent, marked = false): boolean {
    if (node.type === "text") return marked && this.typed(node) !== node.value;
    return (
      "children" in node &&
      node.children.some((child) =>
        this.escapedInMark(child, marked || inlineMarks.has(node.type)),
      )
    );
  }

  /** Chat sends adjacent paragraphs one line apart and other blocks one
   * blank line apart, so each blank line the source has beyond that is an
   * empty paragraph, as the composer held it. */
  separated(sources: readonly RootContent[], blocks: readonly EditorNode[]) {
    if (!this.#chat) return [...blocks];
    return blocks.flatMap((block, index) => {
      const before = sources[index - 1];
      if (!before) return [block];
      const paragraphs =
        block.type === schema.nodes.paragraph &&
        blocks[index - 1]?.type === schema.nodes.paragraph;
      const gap = this.markdown.slice(
        before.position?.end.offset,
        sources[index]?.position?.start.offset,
      );
      const lines = gap.split("\n").length - 1;
      const blank = Math.max(0, lines - (paragraphs ? 1 : 2));
      return [
        ...Array.from({ length: blank }, () => schema.nodes.paragraph.create()),
        block,
      ];
    });
  }

  /** The editor keeps the whole link when it wraps a single image.
   * References stay editable source because their definitions can change. */
  imagePreview(node: RootContent, marks: readonly Mark[]) {
    if (this.#remainingImages <= 0) return;
    const image =
      node.type === "link" && node.children.length === 1
        ? node.children[0]
        : node;
    if (image?.type !== "image") return;
    const source = this.raw(node);
    const url = safeMessageUrl(image.url);
    if (!url || /[\r\n]/.test(source)) return;
    this.#remainingImages--;
    return schema.nodes.markdown_image.create(
      { source, url, alt: image.alt ?? "", title: image.title },
      null,
      marks,
    );
  }

  singleLine(node: Paragraph | Heading) {
    return node.children
      .flatMap((child) => this.inline(child, [], false))
      .every((child) => !child.isText || !child.textContent.includes("\n"));
  }

  /** A descendant's source slice still includes continuation-line quote/list
   * prefixes. Fall back at the root container so serialization cannot add
   * them a second time. Fully supported containers keep their rich structure. */
  supportedBlock(node: RootContent): boolean {
    // Chat text keeps its newlines, so it has no folded source to tell apart.
    if (node.type === "paragraph")
      return this.#chat
        ? !this.escapedInMark(node, this.raw(node).includes(SPOILER))
        : this.singleLine(node);
    // The chat composer formats no headings or task items.
    if (node.type === "heading") return !this.#chat && this.singleLine(node);
    if (node.type === "code") return node.meta == null;
    if (node.type === "blockquote")
      return node.children.every((child) => this.supportedBlock(child));
    return (
      node.type === "list" &&
      node.children.every(
        (item) =>
          (!this.#chat || item.checked == null) &&
          (item.children.length === 0 ||
            item.children[0]?.type === "paragraph") &&
          item.children.every((child) => this.supportedBlock(child)),
      )
    );
  }

  #blocks: {
    [Type in RootContent["type"]]?: (
      node: Extract<RootContent, { type: Type }>,
    ) => EditorNode;
  } = {
    heading: (node) =>
      schema.nodes.heading.create(
        { level: node.depth },
        node.children.flatMap((child) => this.inline(child)),
      ),
    paragraph: (node) => {
      const inline = node.children.flatMap((child) => this.inline(child));
      return schema.nodes.paragraph.create(
        null,
        this.#chat ? spoilers(inline) : inline,
      );
    },
    code: (node) =>
      schema.nodes.code_block.create(
        { language: node.lang ?? null },
        text(node.value),
      ),
    blockquote: (node) =>
      schema.nodes.blockquote.create(
        null,
        node.children.length
          ? this.separated(
              node.children,
              node.children.map((child) => this.block(child)),
            )
          : schema.nodes.paragraph.create(),
      ),
    list: (node) =>
      schema.nodes[node.ordered ? "ordered_list" : "bullet_list"].create(
        {
          ...(node.ordered ? { order: node.start ?? 1 } : {}),
          spread: node.spread,
        },
        node.children.map((item) => this.listItem(item)),
      ),
  };

  block(node: RootContent): EditorNode {
    const build = this.#blocks[node.type] as
      | ((node: RootContent) => EditorNode)
      | undefined;
    return build
      ? build(node)
      : schema.nodes.paragraph.create(null, text(this.raw(node)));
  }

  listItem(item: ListItem): EditorNode {
    const first = item.children[0];
    const label =
      first?.type === "paragraph" && first.children.length === 1
        ? first.children[0]
        : undefined;
    const emptyTask =
      item.checked != null &&
      label?.type === "text" &&
      this.raw(label) === EMPTY_TASK_LABEL;
    return schema.nodes.list_item.create(
      { spread: item.spread, checked: item.checked ?? null },
      item.children.length
        ? this.separated(
            item.children,
            item.children.map((child, index) =>
              emptyTask && index === 0
                ? schema.nodes.paragraph.create()
                : this.block(child),
            ),
          )
        : schema.nodes.paragraph.create(),
    );
  }

  /** An unsupported top-level block: a table a document can show whole, or
   * its source as text. */
  sourceBlock(node: RootContent, tables: boolean): EditorNode {
    const source = this.raw(node);
    if (!this.#chat && node.type === "table" && tables) {
      const columns = node.children[0]?.children.length ?? 0;
      // GFM pads short rows and hides extra cells. Keep excessive expansion
      // and any cells the grid would hide visible in the source fallback.
      if (
        columns * node.children.length <= source.length &&
        node.children.every((row) => row.children.length <= columns)
      )
        return schema.nodes.markdown_table.create({ source });
    }
    return schema.nodes.paragraph.create(null, text(source));
  }
}

/** Use the existing editor schema; unsupported syntax remains editable source. */
export function documentEditorDraft(
  markdown: string,
  renderImages = false,
  mode: ComposerMarkdownMode = "document",
) {
  if (markdown.length > DOCUMENT_DRAFT_LENGTH) return mentionDraft(markdown);
  if (scanMarkdown(markdown).tooDeep) return mentionDraft(markdown);
  const tree = fromMarkdown(markdown, {
    extensions: [gfmStrikethrough(), gfmTable(), gfmTaskListItem()],
    mdastExtensions: [
      gfmStrikethroughFromMarkdown(),
      gfmTableFromMarkdown(),
      gfmTaskListItemFromMarkdown(),
    ],
  });
  const reader = new DraftReader(markdown, renderImages, mode);
  const tables =
    !tree.children.some((node) => node.type === "table") ||
    fitsDocumentRenderBudget(markdown, undefined, DOCUMENT_MARKDOWN_LENGTH);
  const blocks = tree.children.map((node) =>
    reader.supportedBlock(node)
      ? reader.block(node)
      : reader.sourceBlock(node, tables),
  );
  const doc = schema.nodes.doc.create(
    null,
    blocks.length
      ? reader.separated(tree.children, blocks)
      : schema.nodes.paragraph.create(),
  );
  doc.check();
  return projectComposerDocument(doc).draft;
}

/** Preview the image just completed in formatted editing. */
export function applyDocumentImageInput(tr: Transaction) {
  const { $from, empty } = tr.selection;
  const before = $from.nodeBefore;
  if (!empty || $from.parent.type.spec.code || !before?.text?.includes("!["))
    return false;

  const projection = projectComposerDocument(tr.doc);
  const context = composerMarkdownContext(tr.doc, projection);
  const end = projection.source($from.pos);
  const minimum = end - before.text.length;
  const { images, tooDeep } = scanMarkdown(context.text);
  const match =
    !tooDeep &&
    images.find(
      (image) =>
        image.type === "image" &&
        image.position?.end.offset === end &&
        (image.position.start.offset ?? -1) >= minimum,
    );
  const start = match ? match.position?.start.offset : undefined;
  if (start === undefined) return false;

  const image = documentEditorDraft(context.text.slice(start, end), true);
  const doc = readComposerSnapshot(image.document, "document");
  const atom = doc?.firstChild?.firstChild;
  if (atom?.type !== schema.nodes.markdown_image) return false;
  const from = $from.pos - (end - start);
  tr.replaceWith(from, $from.pos, atom.mark(before.marks));
  tr.setSelection(TextSelection.create(tr.doc, from + atom.nodeSize));
  return true;
}

/** Pasting or typing can add previews to an existing draft. Leave surplus
 * image source editable before ProseMirror creates any node views for it. */
export function limitDocumentImageAtoms(tr: Transaction) {
  let remaining = MARKDOWN_IMAGE_LIMIT;
  const overflow: { position: number; node: EditorNode }[] = [];
  tr.doc.descendants((node, position) => {
    if (node.type === schema.nodes.markdown_image && --remaining < 0)
      overflow.push({ position, node });
  });
  for (const { position, node } of overflow.reverse())
    tr.replaceWith(
      position,
      position + node.nodeSize,
      schema.text(node.attrs.source, node.marks),
    );
}

/** CommonMark document structure; bounded-parser fallbacks stay exact source. */
export function documentEditorMarkdown(draft: MentionDraft) {
  return composerMarkdown(draft, {
    mode: draft.document ? "document" : "chat",
  });
}
