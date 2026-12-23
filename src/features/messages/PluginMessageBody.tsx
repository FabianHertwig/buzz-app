import { useMemo, type CSSProperties, type ReactNode } from "react";
import { MessagePreviewLink } from "../conversation/MessagePreviewLink";
import type { Navigation } from "../navigation/controller";
import { messagePreview } from "./message-preview";
import styles from "./Messages.module.css";
import { MessageBody } from "../conversation/MessageBody";
import type { ConversationExtensions } from "../conversation/contracts";
import { MessageMarkdown } from "./MessageMarkdown";
import type { MessageRowProps } from "./MessageRow";
import { useReferenceDirectory } from "./ReferenceText";

/** A message's body alone, as its row would draw it, for plugin surfaces
 * such as table cells: no avatar, byline, bubble, actions or reactions. */
export type MessageBodyProps = Pick<
  MessageRowProps,
  | "row"
  | "session"
  | "scope"
  | "participantProfiles"
  | "media"
  | "onOpenLink"
  | "canOpenLink"
> & {
  /** Host-only Markdown with native links, masked spoilers and no media
   * or plugin renderers. Requires MessageBody.supportsPreview === true. */
  preview?: true | undefined;
  /** Clamps the ordinary body. Preview callers own clipping and link focus. */
  lines?: number | undefined;
};

const noMedia = () => undefined;

export function PluginMessageBody({
  row,
  session,
  scope,
  participantProfiles,
  media,
  onOpenLink,
  canOpenLink,
  lines,
  preview,
  extensions,
  navigation,
}: MessageBodyProps & {
  extensions: ConversationExtensions;
  navigation?: Navigation | undefined;
}) {
  const directory = useReferenceDirectory(session, participantProfiles);
  const projection = useMemo(
    () => (preview ? messagePreview(row) : undefined),
    [preview, row],
  );
  if (projection !== undefined) {
    const link = (url: string, label: ReactNode) => (
      <MessagePreviewLink
        url={url}
        session={session}
        scope={scope}
        navigation={navigation}
        onOpenLink={onOpenLink}
        canOpenLink={canOpenLink}
      >
        {label}
      </MessagePreviewLink>
    );
    const render = (part: MessageBodyProps["row"]) => (
      <MessageMarkdown
        row={part}
        directory={directory}
        session={session}
        scope={session?.scope ?? scope}
        participantProfiles={participantProfiles}
        media={noMedia}
        onOpenLink={onOpenLink}
        interactive={false}
        previewLink={link}
      />
    );
    if (typeof projection === "string")
      return (
        <div className={styles.previewBody}>
          <div className={styles.plainText}>{projection}</div>
        </div>
      );
    return (
      <div className={styles.previewBody}>
        {projection.body && render(projection.body)}
        {projection.quote && (
          <blockquote>
            <span className="text-label-sm">Forwarded message</span>
            {render(projection.quote)}
          </blockquote>
        )}
      </div>
    );
  }
  const markdown = (
    <MessageMarkdown
      row={row}
      directory={directory}
      session={session}
      scope={scope}
      extensions={extensions}
      media={media}
      onOpenLink={onOpenLink}
      canOpenLink={canOpenLink}
      participantProfiles={participantProfiles}
    />
  );
  // The legacy box model is the one every engine clamps across block children.
  // Line clamping skips tables, code blocks and plugin cards, so the height is
  // capped as well: the lines of message text and the body's top margin.
  // Messages.module.css drops the gaps between blocks so the cap holds them.
  const clamp: CSSProperties | undefined =
    lines && lines > 0
      ? {
          display: "-webkit-box",
          WebkitBoxOrient: "vertical",
          WebkitLineClamp: Math.floor(lines),
          maxHeight: `calc(${Math.floor(lines)} * var(--text-message) * var(--text-message--line-height) + var(--space-1))`,
          overflow: "hidden",
        }
      : undefined;
  return (
    <div style={clamp} data-clamped={clamp ? "" : undefined}>
      {extensions.messages ? (
        <MessageBody registry={extensions.messages} message={row}>
          {markdown}
        </MessageBody>
      ) : (
        markdown
      )}
    </div>
  );
}
