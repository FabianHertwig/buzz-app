import type { ComponentPropsWithoutRef, ReactNode } from "react";
import styles from "./ContextNotice.module.css";

type NoticeShellProps =
  | ({ as: "fieldset" } & ComponentPropsWithoutRef<"fieldset">)
  | ({ as?: "div" } & ComponentPropsWithoutRef<"div">);

/** Shared surface for context and permission controls beside an input.
 * Callers own semantics: a fieldset of controls is not a live region. */
export function ContextNoticeShell(props: NoticeShellProps) {
  const className = [styles.shell, "text-body-sm", props.className]
    .filter(Boolean)
    .join(" ");
  if (props.as === "fieldset") {
    const { as: _as, ...rest } = props;
    return <fieldset {...rest} className={className} />;
  }
  const { as: _as, ...rest } = props;
  return <div {...rest} className={className} />;
}

/** A quiet informational consequence line beside an input. */
export function ContextNotice({
  icon,
  children,
}: {
  icon: ReactNode;
  children: ReactNode;
}) {
  return (
    <ContextNoticeShell role="status">
      <div className={styles.row}>
        <span className={styles.icon} aria-hidden="true">
          {icon}
        </span>
        <span className={styles.text}>{children}</span>
      </div>
    </ContextNoticeShell>
  );
}
