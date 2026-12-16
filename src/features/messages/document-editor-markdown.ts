import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmStrikethrough } from "micromark-extension-gfm-strikethrough";
import { gfmStrikethroughFromMarkdown } from "mdast-util-gfm-strikethrough";
import { gfmTable } from "micromark-extension-gfm-table";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmTaskListItem } from "micromark-extension-gfm-task-list-item";
import { gfmTaskListItemFromMarkdown } from "mdast-util-gfm-task-list-item";
import type { Mark, Node as EditorNode } from "prosemirror-model";
import type { RootContent } from "mdast";
import { TextSelection, type Transaction } from "prosemirror-state";
import {
  composerMarkdownContext,
  composerSchema as schema,
  projectComposerDocument,
  readComposerSnapshot,
} from "./composer-document";
import { composerLinkUrl } from "./composer-link";
import { mentionDraft, type MentionDraft } from "./mention-draft";
import { composerMarkdown, EMPTY_TASK_LABEL } from "./composer-markdown";
import { safeMessageUrl, scanMarkdown } from "../relay/message-content";
import {
  DOCUMENT_DRAFT_LENGTH,
  DOCUMENT_MARKDOWN_LENGTH,
  fitsDocumentRenderBudget,
} from "../markdown/document-profile";
import { MARKDOWN_IMAGE_LIMIT } from "../markdown/image-options";

/** Use the existing editor schema; unsupported syntax remains editable source. */
export function documentEditorDraft(markdown: string, renderImages = false) {
  if (markdown.length > DOCUMENT_DRAFT_LENGTH) return mentionDraft(markdown);
  const scan = scanMarkdown(markdown);
  const { tooDeep } = scan;
  if (tooDeep) return mentionDraft(markdown);
  const tree = fromMarkdown(markdown, {
    extensions: [gfmStrikethrough(), gfmTable(), gfmTaskListItem()],
    mdastExtensions: [
      gfmStrikethroughFromMarkdown(),
      gfmTableFromMarkdown(),
      gfmTaskListItemFromMarkdown(),
    ],
  });
  const raw = (node: RootContent) =>
    markdown.slice(
      node.position?.start.offset ?? 0,
      node.position?.end.offset ?? 0,
    );
  const text = (value: string, marks: readonly Mark[] = []) =>
    value ? [schema.text(value, marks)] : [];
  // Link labels serialize as escaped text. Keep the whole source link when a
  // label needs syntax that the link mark cannot represent (code or images).
  const linkLabel = (node: RootContent): boolean =>
    node.type === "text" ||
    node.type === "break" ||
    ((node.type === "strong" ||
      node.type === "emphasis" ||
      node.type === "delete") &&
      node.children.every(linkLabel));
  let remainingImages = renderImages ? MARKDOWN_IMAGE_LIMIT : 0;
  const inline = (
    node: RootContent,
    marks: readonly Mark[] = [],
    previewImages = true,
  ): EditorNode[] => {
    if (node.type === "text")
      return text(
        node.value.replace(/\n/g, " "),
        raw(node) === node.value
          ? marks
          : [...marks, schema.marks.literal.create()],
      );
    if (node.type === "inlineCode")
      return marks.length
        ? text(raw(node), marks)
        : text(node.value, [schema.marks.code.create()]);
    if (node.type === "break")
      return [schema.nodes.hard_break.create(null, null, marks)];
    if (previewImages && remainingImages > 0) {
      // The editor keeps the whole link when it wraps a single image.
      // References stay editable source because their definitions can change.
      const image =
        node.type === "link" && node.children.length === 1
          ? node.children[0]
          : node;
      if (image?.type === "image") {
        const source = raw(node);
        const url = safeMessageUrl(image.url);
        if (url && !/[\r\n]/.test(source)) {
          remainingImages--;
          return [
            schema.nodes.markdown_image.create(
              {
                source,
                url,
                alt: image.alt ?? "",
                title: image.title,
              },
              null,
              marks,
            ),
          ];
        }
      }
    }
    const mark =
      node.type === "strong"
        ? schema.marks.bold
        : node.type === "emphasis"
          ? schema.marks.italic
          : node.type === "delete"
            ? schema.marks.strike
            : undefined;
    if (mark && "children" in node)
      return node.children.flatMap((child) =>
        inline(child, mark.create().addToSet(marks), previewImages),
      );
    if (
      node.type === "link" &&
      composerLinkUrl(node.url) &&
      node.title == null &&
      node.children.length > 0 &&
      node.children.every(linkLabel)
    )
      return node.children.flatMap((child) =>
        inline(
          child,
          [...marks, schema.marks.link.create({ href: node.url })],
          previewImages,
        ),
      );
    return text(raw(node), marks);
  };
  // A descendant's source slice still includes continuation-line quote/list
  // prefixes. Fall back at the root container so serialization cannot add them
  // a second time. Fully supported containers keep their rich structure.
  const supportedBlock = (node: RootContent): boolean =>
    ((node.type === "paragraph" || node.type === "heading") &&
      node.children
        .flatMap((child) => inline(child, [], false))
        .every(
          (child) => !child.isText || !child.textContent.includes("\n"),
        )) ||
    (node.type === "code" && node.meta == null) ||
    (node.type === "blockquote" && node.children.every(supportedBlock)) ||
    (node.type === "list" &&
      node.children.every(
        (item) =>
          (item.children.length === 0 ||
            item.children[0]?.type === "paragraph") &&
          item.children.every(supportedBlock),
      ));
  const block = (node: RootContent): EditorNode => {
    if (node.type === "heading")
      return schema.nodes.heading.create(
        { level: node.depth },
        node.children.flatMap((child) => inline(child)),
      );
    if (node.type === "paragraph")
      return schema.nodes.paragraph.create(
        null,
        node.children.flatMap((child) => inline(child)),
      );
    if (node.type === "code")
      return schema.nodes.code_block.create(
        { language: node.lang ?? null },
        text(node.value),
      );
    if (node.type === "blockquote")
      return schema.nodes.blockquote.create(
        null,
        node.children.length
          ? node.children.map(block)
          : schema.nodes.paragraph.create(),
      );
    if (node.type === "list")
      return schema.nodes[node.ordered ? "ordered_list" : "bullet_list"].create(
        {
          ...(node.ordered ? { order: node.start ?? 1 } : {}),
          spread: node.spread,
        },
        node.children.map((item) => {
          const first = item.children[0];
          const label =
            first?.type === "paragraph" && first.children.length === 1
              ? first.children[0]
              : undefined;
          const emptyTask =
            item.checked != null &&
            label?.type === "text" &&
            raw(label) === EMPTY_TASK_LABEL;
          return schema.nodes.list_item.create(
            { spread: item.spread, checked: item.checked ?? null },
            item.children.length
              ? item.children.map((child, index) =>
                  emptyTask && index === 0
                    ? schema.nodes.paragraph.create()
                    : block(child),
                )
              : schema.nodes.paragraph.create(),
          );
        }),
      );
    return schema.nodes.paragraph.create(null, text(raw(node)));
  };
  const withinTableBudget =
    !tree.children.some((node) => node.type === "table") ||
    fitsDocumentRenderBudget(markdown, undefined, DOCUMENT_MARKDOWN_LENGTH);
  const blocks = tree.children.map((node) => {
    if (supportedBlock(node)) return block(node);
    const source = raw(node);
    if (node.type === "table" && withinTableBudget) {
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
  });
  const doc = schema.nodes.doc.create(
    null,
    blocks.length ? blocks : schema.nodes.paragraph.create(),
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
