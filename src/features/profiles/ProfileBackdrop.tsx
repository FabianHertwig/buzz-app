import type { ReactNode } from "react";
import styles from "./ProfileHero.module.css";

/** Decorative artwork; callers resolve images through their existing media owner. */
export function ProfileBackdrop({
  src,
  children,
  panelArtwork,
}: {
  src: string | null | undefined;
  children?: ReactNode;
  panelArtwork?: boolean;
}) {
  if (!src) return null;
  return (
    <div
      className={styles.avatarBackdrop}
      data-panel-artwork={panelArtwork ? "" : undefined}
      aria-hidden="true"
    >
      <div
        className={styles.avatarBackdropImage}
        style={
          children
            ? undefined
            : { backgroundImage: `url(${JSON.stringify(src)})` }
        }
      >
        {children}
      </div>
    </div>
  );
}
