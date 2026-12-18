import type { ComponentProps, ReactNode } from "react";
import { NavigationItem } from "../../shared/design-system/ui/NavigationItem";
import { CaretRightIcon } from "../../shared/design-system/icons";
import styles from "./Channels.module.css";

type ItemProps = Omit<
  ComponentProps<typeof NavigationItem>,
  "label" | "trailing" | "aria-label"
>;

/** A sidebar list's last row while some of it doesn't show. Hidden unreads
 * take it: "N more unread" with the unread dot. Otherwise it reads `more`,
 * the list's own wording for the rest ("See all", "See more"), and leads on
 * with a caret. A nav card and a conversation's thread list both end this
 * way. The row remounts when it changes between the two, so a focused row
 * never turns into the other action under the person's Enter. */
export function SidebarMoreRow({
  unread,
  label,
  more,
  moreLabel,
  ...item
}: ItemProps & {
  /** Hidden rows with something unread. */
  unread: number;
  /** The list's name, for "N more unread in {label}". */
  label: string;
  more: ReactNode;
  moreLabel: string;
}) {
  return unread > 0 ? (
    <NavigationItem
      key="unread"
      {...item}
      label={`${unread} more unread`}
      trailing={<span className={styles.needsYouDot} aria-hidden="true" />}
      aria-label={`${unread} more unread in ${label}`}
    />
  ) : (
    <NavigationItem
      key="more"
      {...item}
      label={more}
      aria-label={moreLabel}
      trailing={<CaretRightIcon size="1rem" aria-hidden="true" />}
    />
  );
}
