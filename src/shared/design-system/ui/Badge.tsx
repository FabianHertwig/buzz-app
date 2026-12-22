import type { ReactNode, ComponentProps } from "react";
import { node, oneOf, pluginProps } from "../plugin-props";

export const BADGE_TONES = ["neutral", "success", "warning", "danger"] as const;
export type BadgeTone = (typeof BADGE_TONES)[number];

/** Non-interactive metadata; counts retain the dedicated CountBadge semantics.
 * `truncate` lets a badge in a tight row shrink to an ellipsis, with `title`
 * holding the full text. `arrive` fades in a badge that appears late. */
export function Badge({
  children,
  size = "xs",
  tone = "neutral",
  truncate,
  title,
  arrive,
}: {
  children: ReactNode;
  size?: "xs";
  tone?: BadgeTone;
  truncate?: boolean;
  title?: string;
  arrive?: boolean;
}) {
  return (
    <span
      data-buzz-ui=""
      className={arrive ? "buzz-badge buzz-arrive" : "buzz-badge"}
      data-size={size}
      data-tone={tone}
      data-truncate={truncate || undefined}
      title={title}
    >
      {truncate ? (
        <span className="buzz-badge-text">{children}</span>
      ) : (
        children
      )}
    </span>
  );
}

export const plugin = pluginProps<ComponentProps<typeof Badge>>()({
  children: node,
  tone: oneOf(...BADGE_TONES).or("neutral"),
});
