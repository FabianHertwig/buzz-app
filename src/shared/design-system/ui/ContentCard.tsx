import type { ComponentProps } from "react";

/**
 * A raised card inside content, such as a link preview under a message, that
 * opens one destination. The card owns its surface, edge, lift, padding, hover
 * and focus ring; the caller owns what goes inside it. Children that sit
 * against the card's corner, like a thumbnail, take
 * `--content-card-inner-radius` so the corners nest.
 */
export function ContentCard(props: Omit<ComponentProps<"a">, "className">) {
  return <a {...props} data-buzz-ui="" className="buzz-content-card" />;
}
