import type { ReactNode } from "react";
import {
  StillFrame,
  useStillFrame,
} from "../../shared/design-system/ui/StillFrame";
import styles from "./ProfileHero.module.css";

/** Decorative artwork; callers resolve images through their existing media owner. */
export function ProfileBackdrop({
  src,
  children,
  panelArtwork,
  animation,
}: {
  src: string | null | undefined;
  children?: ReactNode;
  panelArtwork?: boolean;
  /** One decoded play of an animated picture, shown in place of `src`;
   * `ending` crossfades back to `src`. */
  animation?: { src: string; ending: boolean } | undefined;
}) {
  const stillFrame = useStillFrame(src);
  if (!src) return null;
  return (
    <div
      className={styles.avatarBackdrop}
      data-panel-artwork={panelArtwork ? "" : undefined}
      aria-hidden="true"
    >
      <div
        className={styles.avatarBackdropImage}
        // Pack portraits drawn as children stay; only a still picture hides.
        data-under-play={
          animation && !children
            ? animation.ending
              ? "ending"
              : "playing"
            : undefined
        }
        style={
          children || stillFrame
            ? undefined
            : { backgroundImage: `url(${JSON.stringify(src)})` }
        }
      >
        {children ??
          (stillFrame && <StillFrame key={src} src={src} loading="eager" />)}
      </div>
      {animation && !children && (
        <div
          key={animation.src}
          className={`${styles.avatarBackdropImage} ${styles.avatarBackdropPlay}`}
          data-ending={animation.ending || undefined}
          style={{ backgroundImage: `url(${JSON.stringify(animation.src)})` }}
        />
      )}
    </div>
  );
}
