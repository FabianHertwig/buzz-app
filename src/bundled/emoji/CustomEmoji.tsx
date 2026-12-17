import type { ReactNode } from "react";
import { useReadyImage } from "../../shared/design-system/useReadyImage";
import { useSharpImage } from "../../shared/design-system/useSharpImage";
import { PreviewCard } from "../../shared/design-system/ui/PreviewCard";
import type { CustomEmoji as Emoji } from "../../features/relay/emoji";
import type { MediaSize } from "../../features/relay/transport";
import styles from "./Emoji.module.css";

/** Event URLs never bypass the captured community's media policy. Without
 * usable artwork it shows `fallback`, by default its `:shortcode:` text. */
export function CustomEmoji({
  emoji,
  media,
  fallback = `:${emoji.shortcode}:`,
  hint = false,
}: {
  emoji: Emoji;
  media(url: string, size?: MediaSize): string | undefined;
  fallback?: ReactNode;
  /** Show the emoji enlarged above its name on hover where nothing beside it
   * names it, such as in message text. Elsewhere its name stays the system
   * tooltip. */
  hint?: boolean;
}) {
  const src = media(emoji.url, "emoji");
  const literal = `:${emoji.shortcode}:`;
  return src ? (
    <EmojiImage
      key={src}
      src={src}
      literal={literal}
      fallback={fallback}
      hint={hint}
    />
  ) : (
    fallback
  );
}

function EmojiImage({
  src,
  literal,
  fallback,
  hint,
}: {
  src: string;
  literal: string;
  fallback: ReactNode;
  hint: boolean;
}) {
  const ready = useReadyImage(src);
  const { status, failing } = ready;
  const image = useSharpImage(ready);
  // A source that failed keeps its text until a retry loads; the hidden retry
  // loads eagerly and copies nothing, so the text is copied once.
  const placeholder = failing && status !== "loaded";
  if (status === "failed") return fallback;
  const emoji = (
    <img
      {...image}
      className={styles.customEmoji}
      data-copy-emoji={placeholder ? undefined : literal}
      draggable={false}
      alt={placeholder ? "" : literal}
      title={placeholder || hint ? undefined : literal}
      width={22}
      height={22}
      loading={placeholder ? "eager" : image.loading}
      hidden={placeholder}
    />
  );
  return (
    <>
      {placeholder && fallback}
      {hint ? (
        <PreviewCard
          trigger={emoji}
          side="top"
          align="center"
          className={styles.customEmojiPreview}
        >
          {/* The name below is the preview's text; the artwork repeats it. */}
          <img
            className={styles.customEmojiPreviewArt}
            src={src}
            alt=""
            draggable={false}
          />
          <span className={styles.customEmojiPreviewName}>{literal}</span>
        </PreviewCard>
      ) : (
        emoji
      )}
    </>
  );
}
