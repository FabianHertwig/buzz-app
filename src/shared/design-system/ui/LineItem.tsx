import { Button as BaseButton } from "@base-ui/react/button";
import type { ComponentProps, ReactNode } from "react";

/**
 * One row for anything that can be opened. The start says what kind of thing it
 * is, the title names it with any label beside it, the detail says what
 * happened, and the end says who and when.
 *
 * Leave a part out to hide it: every mix keeps the same spacing. Without a
 * `detail` the row takes one line. The end always reads people, time, unread,
 * so those columns line up from row to row.
 */
export function LineItem({
  leading,
  title,
  context,
  label,
  detail,
  detailLines = "one",
  people,
  time,
  trailing,
  unread = false,
  highlighted = false,
  ...props
}: {
  /** An `IconTile`, or an `Avatar` when the row is a person or agent. */
  leading: ReactNode;
  title: ReactNode;
  /** Where it lives, such as a thread's channel. A long title
   * never squeezes it out. */
  context?: ReactNode;
  /** One `Badge` at most. With several to choose from, show what matters most. */
  label?: ReactNode;
  detail?: ReactNode;
  /** `all` wraps the detail and shows it whole. */
  detailLines?: "one" | "all";
  /** An `AvatarStack` of who is behind what's new. */
  people?: ReactNode;
  time?: ReactNode;
  /** One other thing at the end, such as a key that opens the row. */
  trailing?: ReactNode;
  unread?: boolean;
  /** Transient picker focus, separate from a selection. */
  highlighted?: boolean;
} & Omit<
  ComponentProps<typeof BaseButton>,
  "className" | "children" | "title"
>) {
  return (
    <BaseButton
      {...props}
      type={props.type ?? "button"}
      data-buzz-ui=""
      className="buzz-line-item"
      data-single={!detail || undefined}
      data-unread={unread || undefined}
      data-highlighted={highlighted || undefined}
    >
      {leading}
      <span className="buzz-line-item-text">
        <span className="buzz-line-item-line">
          <span className="buzz-line-item-title">{title}</span>
          {context && (
            <span className="buzz-line-item-context"> {context}</span>
          )}
          {label && <span className="buzz-line-item-label"> {label}</span>}
        </span>
        {detail && (
          <span className="buzz-line-item-detail" data-lines={detailLines}>
            {detail}
          </span>
        )}
      </span>
      <span className="buzz-line-item-end">
        {trailing}
        {people && <span className="buzz-line-item-people">{people}</span>}
        {time && <span className="buzz-line-item-time">{time}</span>}
        <span className="buzz-line-item-dot">
          {unread && <span className="sr-only"> Unread</span>}
        </span>
      </span>
    </BaseButton>
  );
}
