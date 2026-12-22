import type { Node as EditorNode } from "prosemirror-model";
import { useEffect, useMemo, useState } from "react";
import type {
  ContributionReader,
  LinkPreviewRenderer,
  LinkPreviewSettings,
} from "../conversation/contracts";
import {
  type LinkDismissal,
  LinkDismissContext,
} from "../conversation/LinkLabelContext";
import {
  composerSchema,
  projectComposerDocument,
  readComposerSnapshot,
} from "./composer-document";
import { angleLinkEdit, linkAt } from "./link-forms";
import { LinkPreviews } from "./LinkPreviews";
import { mayHavePreviewLinks, previewCards, previewUrl } from "./preview-links";

/** Previews wait for typing to pause, so a half-typed address is never read. */
export const SETTLE_MS = 600;

type Edit = Readonly<{ start: number; end: number; text: string }>;

/** The draft as its previews read it. The draft's text holds only a link
 * mark's label, but Send links the label to the mark's destination, so here a
 * marked span reads as a Markdown link to that destination. `edit` maps an edit
 * of this text back onto the draft's text; dismissing a marked link's card
 * writes it out in the `<url>` form, keeping its label. */
export function draftLinkSource(draft: {
  text: string;
  document?: unknown;
}): Readonly<{ text: string; edit(edit: Edit): Edit | undefined }> {
  const doc = readComposerSnapshot(draft.document);
  if (!doc) return { text: draft.text, edit: (edit) => edit };
  return markedLinkSource(doc);
}

// Stands in for text no reader sees as written, and labels a marked link
// `edit` can't write out, so its card offers no dismiss. Typed text rarely
// holds U+FFFC; a link that does only loses its card or its dismiss.
const kept = "\uFFFC";

/** The cards a draft's preview text earns. An address that runs into hidden
 * text is not the one Send writes, so it gets none. */
export const draftCards = (text: string, communityOrigin?: string) =>
  previewCards(text, [], communityOrigin).flatMap((card) =>
    /\uFFFC|%EF%BF%BC/i.test(card.url)
      ? []
      : card.at !== undefined && text.startsWith(`[${kept}]`, card.at)
        ? [{ url: card.url }]
        : [card],
  );

function markedLinkSource(doc: EditorNode) {
  const projection = projectComposerDocument(doc);
  const draft = projection.draft.text;
  const { code, link, literal, spoiler } = composerSchema.marks;
  // Spans Send writes differently from the draft's text: a marked link, or
  // text it sends hidden or defused, which no reader sees as a link.
  const spans: {
    start: number;
    end: number;
    href?: string;
    plain: boolean;
  }[] = [];
  doc.descendants((node, position) => {
    // Send fences a code block, so its text is never a link.
    if (node.isTextblock && node.type.spec.code) {
      spans.push({
        start: projection.source(position + 1),
        end: projection.source(position + node.nodeSize - 1),
        plain: false,
      });
      return false;
    }
    if (!node.isInline) return;
    const mark = link.isInSet(node.marks);
    const hidden = [spoiler, code, literal].some(
      (type) => type.isInSet(node.marks) && (type !== literal || !mark),
    );
    if (!mark && !hidden) return;
    // A destination Markdown can only write in the `<url>` form gets no card.
    const href =
      hidden || /[\s<>]/.test(mark?.attrs.href) ? undefined : mark?.attrs.href;
    const start = projection.source(position);
    const end = projection.source(position + node.nodeSize);
    const plain =
      node.isText &&
      node.marks.every((item) => item.type === link || item.type === literal);
    const last = spans.at(-1);
    if (last?.end === start && last.href === href) {
      last.end = end;
      last.plain &&= plain;
    } else {
      // Text written in at the span's start takes the formatting there.
      const inherited = doc
        .resolve(position)
        .marks()
        .some((item) => item.type !== link && item.type !== literal);
      spans.push({ start, end, href, plain: plain && !inherited });
    }
  });
  let text = "";
  let offset = 0;
  const written: ((typeof spans)[number] & { from: number; to: number })[] = [];
  for (const span of spans) {
    text += draft.slice(offset, span.start);
    const from = text.length;
    // A link's label is the draft's own text; only the destination matters.
    text +=
      span.href === undefined
        ? draft.slice(span.start, span.end).replace(/[^\r\n]/g, kept)
        : `[${span.plain ? "link" : kept}](${span.href.replace(/[\\()]/g, "\\$&")})`;
    written.push({ ...span, from, to: text.length });
    offset = span.end;
  }
  text += draft.slice(offset);
  const onDraft = (at: number) =>
    written.reduce(
      (shifted, span) =>
        at >= span.to
          ? shifted + span.end - span.start - (span.to - span.from)
          : shifted,
      at,
    );
  return {
    text,
    edit(edit: Edit) {
      const span = written.find(
        (item) => edit.start < item.to && edit.end > item.from,
      );
      if (!span)
        return { ...edit, start: onDraft(edit.start), end: onDraft(edit.end) };
      // Written out as text, a label keeps only its characters, so one with
      // formatting or a chip stays a link.
      if (
        span.href === undefined ||
        !span.plain ||
        edit.start !== span.from ||
        edit.end !== span.to
      )
        return undefined;
      const label = draft
        .slice(span.start, span.end)
        .replace(/[\\`*_[\]<>|~&]/g, "\\$&");
      return {
        start: span.start,
        end: span.end,
        text: `[${label}](<${span.href}>)`,
      };
    },
  };
}

/** The draft's text once typing pauses, or "" while it has no links. Pass
 * `undefined` while the composer holds something else, such as an edit. A
 * draft that opens or comes back with links settles at once. */
export function useSettledLinks(text: string | undefined) {
  const linked = text && mayHavePreviewLinks(text) ? text : "";
  const [settled, setSettled] = useState(linked);
  const shown = text !== undefined;
  const [wasShown, setWasShown] = useState(shown);
  if (wasShown !== shown) {
    setWasShown(shown);
    setSettled(linked);
  }
  // A draft without links has nothing to wait for, and a link typed later
  // must not briefly show the cards of one deleted earlier.
  if (!linked && settled) setSettled("");
  useEffect(() => {
    if (!linked || linked === settled) return;
    const timer = setTimeout(() => setSettled(linked), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [linked, settled]);
  return [linked ? settled : "", setSettled] as const;
}

/** The cards a draft's links will get once sent, from renderers that set
 * `drafts`. A card's dismiss rewrites its link to `<url>` in the draft, so the
 * message goes out asking for no preview and no reader ever sees one. */
export function ComposerLinkPreviews({
  settled,
  settle,
  current,
  registry,
  settings,
  communityOrigin,
  onOpenLink,
  onDrawn,
  replace,
}: {
  /** The draft's text from {@link useSettledLinks}. */
  settled: string;
  /** Settles the draft's text at once, after an edit made here. */
  settle(text: string): void;
  /** The draft now, which may have moved on since it settled. */
  current(): string;
  registry: ContributionReader<LinkPreviewRenderer>;
  settings?: LinkPreviewSettings | undefined;
  communityOrigin?: string | undefined;
  onOpenLink(url: string): boolean;
  onDrawn(drawn: boolean): void;
  /** Applies one edit to the draft in place; false when it could not. */
  replace(edit: Edit): boolean;
}) {
  const links = useMemo(
    () => draftCards(settled, communityOrigin),
    [settled, communityOrigin],
  );
  const dismiss = async (link: LinkDismissal) => {
    const target =
      "at" in link
        ? linkAt(settled, link.at, (url) => previewUrl(url) === link.url)
        : link;
    const latest = current();
    const edit = target && angleLinkEdit(latest, target);
    if (!edit || !replace(edit))
      throw new Error("This link can’t be changed here.");
    settle(
      `${latest.slice(0, edit.start)}${edit.text}${latest.slice(edit.end)}`,
    );
  };
  return (
    <LinkDismissContext.Provider value={dismiss}>
      <LinkPreviews
        links={links}
        registry={registry}
        settings={settings}
        onOpenLink={onOpenLink}
        onDrawn={onDrawn}
      />
    </LinkDismissContext.Provider>
  );
}
