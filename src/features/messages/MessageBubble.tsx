import type { ReactNode } from "react";
import styles from "./Messages.module.css";

export type MessageBubbleProps = {
  /** Use the viewer's paired fill and ink. The caller determines authorship. */
  own: boolean;
  children?: ReactNode;
};

/** A raised surface only. The caller places and clips its own content. */
export function MessageBubble({ own, children }: MessageBubbleProps) {
  return (
    <div className={styles.raisedBubble} data-own={own || undefined}>
      {children}
    </div>
  );
}
