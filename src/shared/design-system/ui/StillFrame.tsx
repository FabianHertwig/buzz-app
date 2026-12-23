import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useReadyImage } from "../useReadyImage";

/** The host's check for pictures to draw only the first frame of, given while
 * avatars stay still. Which sources may move is the host's to know. */
export const ShouldFreezeContext = createContext<
  ((src: string) => boolean) | null
>(null);

/** Whether to draw only this picture's first frame. */
export function useStillFrame(src: string | null | undefined) {
  const shouldFreeze = useContext(ShouldFreezeContext);
  return !!src && !!shouldFreeze?.(src);
}

/** Whether to show a picture's fallback: at once if it failed or is failing,
 * and only after a moment while it loads, so a quick load doesn't flash it. */
export function useFallbackDue(
  status: "loading" | "loaded" | "failed",
  failing: boolean,
) {
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (status !== "loading") return;
    const timer = window.setTimeout(() => setLate(true), 150);
    return () => window.clearTimeout(timer);
  }, [status]);
  return status === "failed" || (status === "loading" && (failing || late));
}

/** Draws the part of `image` that covers the canvas's box, at the screen's
 * resolution but never above the image's own. False if it can't be drawn. */
function draw(image: HTMLImageElement, canvas: HTMLCanvasElement) {
  const { clientWidth, clientHeight } = canvas;
  const context = canvas.getContext("2d");
  if (!context) return false;
  const ratio = clientHeight / clientWidth;
  const { naturalWidth, naturalHeight } = image;
  // An SVG may have no size of its own; it fills the canvas.
  const sized = naturalWidth > 0 && naturalHeight > 0;
  const width = sized ? Math.min(naturalWidth, naturalHeight / ratio) : 0;
  const height = width * ratio;
  const shown = clientWidth * window.devicePixelRatio;
  const scaled = sized ? Math.min(shown, width) : shown;
  canvas.width = Math.max(1, Math.round(scaled));
  canvas.height = Math.max(1, Math.round(scaled * ratio));
  try {
    // A canvas draws an animated image's first frame, and never advances it.
    if (sized)
      context.drawImage(
        image,
        (naturalWidth - width) / 2,
        (naturalHeight - height) / 2,
        width,
        height,
        0,
        0,
        canvas.width,
        canvas.height,
      );
    else context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return true;
  } catch {
    return false;
  }
}

/** A picture's first frame, with `fallback` if it's slow to draw or can't be. Key it by `src`, and lay out both its image, which must stay unseen, and
 * its canvas over the same box. */
export function StillFrame({
  src,
  fallback,
  loading,
}: {
  src: string;
  fallback?: ReactNode;
  loading?: "eager" | "lazy" | undefined;
}) {
  const { status, failing, image } = useReadyImage(src, loading);
  const canvas = useRef<HTMLCanvasElement>(null);
  // Kept once its element is gone, to draw again at another size.
  const loaded = useRef<HTMLImageElement>(null);
  const [drawn, setDrawn] = useState<boolean>();
  const fallbackDue = useFallbackDue(
    drawn ? "loaded" : drawn === false ? "failed" : "loading",
    failing,
  );
  const { ref } = image;
  useLayoutEffect(() => {
    const target = canvas.current;
    if (status !== "loaded" || !target) return;
    loaded.current ??= ref.current;
    const picture = loaded.current;
    if (!picture) return;
    let width = 0;
    let height = 0;
    const update = () => {
      const { clientWidth, clientHeight } = target;
      // Without a box, such as in a hidden pane, it waits for one.
      if (!clientWidth || !clientHeight) return;
      if (
        Math.abs(clientWidth - width) <= width / 10 &&
        Math.abs(clientHeight - height) <= height / 10
      )
        return;
      width = clientWidth;
      height = clientHeight;
      setDrawn(draw(picture, target));
    };
    update();
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(update);
    observer?.observe(target);
    return () => {
      observer?.disconnect();
      // Browsers can hold a dropped canvas's pixels for a while.
      target.width = 0;
    };
  }, [status, ref]);
  return (
    <>
      {drawn === undefined && status !== "failed" && (
        <img {...image} alt="" referrerPolicy="no-referrer" />
      )}
      {drawn !== false && <canvas ref={canvas} data-loaded={drawn} />}
      {fallbackDue && fallback}
    </>
  );
}
