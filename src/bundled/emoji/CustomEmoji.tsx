import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { queueLoad, scrolling } from "../../shared/design-system/image-queue";
import {
  imageOutcome,
  useReadyImage,
} from "../../shared/design-system/useReadyImage";
import { useSharpImage } from "../../shared/design-system/useSharpImage";
import type { CustomEmoji as Emoji } from "../../features/relay/emoji";
import type { MediaSize } from "../../features/relay/transport";
import styles from "./Emoji.module.css";

/** Event URLs never bypass the captured community's media policy. Without
 * usable artwork it shows `fallback`, by default its `:shortcode:` text. */
export function CustomEmoji({
  emoji,
  media,
  fallback = `:${emoji.shortcode}:`,
}: {
  emoji: Emoji;
  media(url: string, size?: MediaSize): string | undefined;
  fallback?: ReactNode;
}) {
  const src = media(emoji.url, "emoji");
  const literal = `:${emoji.shortcode}:`;
  return src ? (
    <QueuedEmoji key={src} src={src} literal={literal} fallback={fallback} />
  ) : (
    fallback
  );
}

type EmojiImageProps = { src: string; literal: string; fallback: ReactNode };

/** Hundreds can mount at once, so each waits its turn in an empty box: an
 * `<img>` without a source would lay out its alt text. One whose outcome is
 * known starts at once unless the reader is scrolling it, to paint in a
 * remounted row's first frame. */
function QueuedEmoji(props: EmojiImageProps) {
  const { src, literal } = props;
  const [start, setStart] = useState<"atOnce" | "queued" | undefined>(() =>
    imageOutcome(src) !== undefined && !scrolling() ? "atOnce" : undefined,
  );
  const box = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (start || !box.current) return;
    // Something is scrolling; before the first paint, see whether it is what
    // holds this emoji.
    if (imageOutcome(src) !== undefined && !scrolling(box.current))
      return setStart("atOnce");
    return queueLoad(box.current, () => setStart("queued"));
  }, [start, src]);
  if (start) return <EmojiImage {...props} queued={start === "queued"} />;
  return (
    <span
      ref={box}
      role="img"
      aria-label={literal}
      title={literal}
      className={styles.customEmoji}
      data-copy-emoji={literal}
    />
  );
}

function EmojiImage({
  src,
  literal,
  fallback,
  queued,
}: EmojiImageProps & { queued: boolean }) {
  const ready = useReadyImage(src);
  const { status, failing } = ready;
  const image = useSharpImage(ready);
  // A source that failed keeps its text until a retry loads; the hidden retry
  // loads eagerly and copies nothing, so the text is copied once.
  const placeholder = failing && status !== "loaded";
  if (status === "failed") return fallback;
  return (
    <>
      {placeholder && fallback}
      <img
        {...image}
        className={styles.customEmoji}
        data-copy-emoji={placeholder ? undefined : literal}
        draggable={false}
        alt={placeholder ? "" : literal}
        title={placeholder ? undefined : literal}
        width={22}
        height={22}
        // The queue decides when; WebKit starts lazy images in bursts mid-scroll.
        loading="eager"
        // A row that scrolls in would otherwise decode all its emoji at once.
        decoding={queued ? "async" : image.decoding}
        hidden={placeholder}
      />
    </>
  );
}
