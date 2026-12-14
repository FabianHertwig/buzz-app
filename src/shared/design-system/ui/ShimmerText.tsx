import styles from "./ShimmerText.module.css";

/** Live-work text glow. The caller decides when work is live; text stays readable and unchanged for assistive tech. */
export function ShimmerText({
  active = true,
  children,
}: {
  active?: boolean;
  children: string;
}) {
  return (
    <span className={styles.text} data-text={children}>
      <span className={styles.label} data-active={active || undefined}>
        {children}
      </span>
    </span>
  );
}
