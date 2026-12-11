import type { ReactNode } from "react";
import styles from "./ContextNotice.module.css";

/** A quiet consequence or context line beside an input. */
export function ContextNotice({
  icon,
  children,
}: {
  icon: ReactNode;
  children: ReactNode;
}) {
  return (
    <div role="status" className={`${styles.notice} text-body-sm`}>
      <span className={styles.icon} aria-hidden="true">
        {icon}
      </span>
      <span className={styles.text}>{children}</span>
    </div>
  );
}
