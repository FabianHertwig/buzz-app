import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { queueLoad, scrolling } from "../../shared/design-system/image-queue";
import {
  imageOutcome,
  useReadyImage,
} from "../../shared/design-system/useReadyImage";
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
  // A closed preview still costs a trigger's hooks and listeners, and a
  // timeline can hold many emoji. Each draws as a bare image until the pointer
  // first reaches it.
  const [reached, setReached] = useState<Reached>();
  return src ? (
    <QueuedEmoji
      key={src}
      src={src}
      literal={literal}
      fallback={fallback}
      hint={hint}
      reached={reached}
      onReach={setReached}
    />
  ) : (
    fallback
  );
}

/** Where the pointer first reached an emoji, and the emoji's drawn width. */
type Reached = { x: number; y: number; width: number };

type EmojiImageProps = {
  src: string;
  literal: string;
  fallback: ReactNode;
  hint: boolean;
  reached: Reached | undefined;
  onReach(reached: Reached): void;
};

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
  if (start)
    return (
      <EmojiImage
        // The image remounts into its preview's trigger, already loaded and
        // without going back through the queue.
        key={props.reached ? "preview" : "bare"}
        {...props}
        queued={start === "queued"}
      />
    );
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
  hint,
  reached,
  onReach,
  queued,
}: EmojiImageProps & { queued: boolean }) {
  const ready = useReadyImage(src);
  const { status, failing } = ready;
  const image = useSharpImage(ready);
  const { ref } = ready.image;
  // The pointer entered the bare image this one replaced, so a pointer that
  // now rests sends this one nothing to open its preview. Repeat the entry and
  // the move it missed, if the pointer is still over it, once the trigger's
  // own effect is listening: a child's effects run before this one. Without
  // them the preview would wait for the pointer's next move.
  useEffect(() => {
    const emoji = ref.current;
    if (
      !reached ||
      !emoji ||
      emoji.ownerDocument.elementFromPoint?.(reached.x, reached.y) !== emoji
    )
      return;
    const at = { clientX: reached.x, clientY: reached.y };
    emoji.dispatchEvent(new MouseEvent("mouseenter", at));
    emoji.dispatchEvent(new MouseEvent("mousemove", { ...at, bubbles: true }));
  }, [ref, reached]);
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
      // The queue decides when; WebKit starts lazy images in bursts mid-scroll.
      loading="eager"
      // A row that scrolls in would otherwise decode all its emoji at once.
      decoding={queued ? "async" : image.decoding}
      hidden={placeholder}
      onPointerEnter={
        hint && !reached
          ? (event) =>
              onReach({
                x: event.clientX,
                y: event.clientY,
                width: event.currentTarget.getBoundingClientRect().width,
              })
          : undefined
      }
    />
  );
  return (
    <>
      {placeholder && fallback}
      {hint && reached ? (
        <PreviewCard
          trigger={emoji}
          side="top"
          align="center"
          className={styles.customEmojiPreview}
        >
          <PreviewArt src={src} inline={reached.width} />
          <span className={styles.customEmojiPreviewName}>{literal}</span>
        </PreviewCard>
      ) : (
        emoji
      )}
    </>
  );
}

/** The emoji enlarged above its name, which is the preview's text. Artwork
 * that failed to load, or that would draw no larger than the emoji already
 * does, as in a message that is one large emoji, leaves the name alone. */
function PreviewArt({ src, inline }: { src: string; inline: number }) {
  const ready = useReadyImage(src, "eager");
  const image = useSharpImage(ready);
  const [enlarges, setEnlarges] = useState(true);
  const { ref } = ready.image;
  useLayoutEffect(() => {
    const art = ref.current;
    // The card isn't laid out yet, so read the width its style resolves to.
    if (art && parseFloat(getComputedStyle(art).width) <= inline)
      setEnlarges(false);
  }, [ref, inline]);
  if (ready.status === "failed" || !enlarges) return null;
  return (
    <img
      {...image}
      className={styles.customEmojiPreviewArt}
      alt=""
      draggable={false}
    />
  );
}
