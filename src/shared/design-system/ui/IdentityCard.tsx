import type { ComponentProps, ReactNode } from "react";
import styles from "./IdentityCard.module.css";
import { ProfileBackdrop } from "./ProfileBackdrop";

type IdentityCardProps = {
  /** Their picture, drawn to fill: an `Avatar size="fill"` in the shape that
   * says whether they are a person or an agent. */
  portrait: ReactNode;
  /** Handlers for the portrait's box, such as replaying it when pointed at. */
  portraitProps?: Omit<ComponentProps<"div">, "className" | "children">;
  /** The picture the wash behind the portrait is made from. Without one the
   * card takes a flat fill. */
  picture: string | undefined;
  /** One play of an animated picture, as `Avatar` takes it. */
  animation?: ComponentProps<typeof ProfileBackdrop>["animation"];
  /** Artwork the wash draws in place of `picture`, such as a built-in
   * portrait. */
  backdropArtwork?: ReactNode;
  name: ReactNode;
  /** A small icon before the name that says what they are, such as an agent. */
  nameIcon?: ReactNode;
  /** The lines under the name, such as a local time or status. */
  children?: ReactNode;
};

/**
 * Who someone is at a glance: their portrait over a soft wash of their own
 * picture, their name, and a few lines about them. It holds no controls and
 * draws no outer surface, so a preview, a button or a carousel can each frame
 * it; inside a floating surface it takes that surface's inner corners. The
 * caller supplies who they are and decides what the lines say.
 */
export function IdentityCard({
  portrait,
  portraitProps,
  picture,
  animation,
  backdropArtwork,
  name,
  nameIcon,
  children,
}: IdentityCardProps) {
  return (
    <div
      data-buzz-ui=""
      className={styles.card}
      data-no-picture={!picture || undefined}
    >
      <div className={styles.backdrop}>
        <ProfileBackdrop src={picture} animation={animation}>
          {backdropArtwork}
        </ProfileBackdrop>
      </div>
      <div className={styles.artwork}>
        <div {...portraitProps} className={styles.portrait}>
          {portrait}
        </div>
      </div>
      <div className={styles.identity}>
        <div className={`${styles.name} text-label-sm`}>
          {nameIcon}
          {name}
        </div>
        {children}
      </div>
    </div>
  );
}

/** A quiet line under the name. */
export function IdentityCardLine(
  props: Omit<ComponentProps<"div">, "className">,
) {
  return <div {...props} className="text-caption text-secondary" />;
}
