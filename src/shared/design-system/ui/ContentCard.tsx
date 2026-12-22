import type { ComponentProps } from "react";

/**
 * A card inside content, such as a link preview under a message, that
 * opens one destination. The card owns its surface, edge, padding, hover
 * and focus ring. The caller owns what goes inside it. Children that sit
 * against the card's corner, like a thumbnail, take
 * `--content-card-inner-radius` so the corners nest.
 */
export function ContentCard(props: Omit<ComponentProps<"a">, "className">) {
  return <a {...props} data-buzz-ui="" className="buzz-content-card" />;
}

/** The same surface for content with independent links or controls. Only the
 * controls are interactive. The content sets the width within the column. */
export function ContentCardSection(
  props: Omit<ComponentProps<"section">, "className">,
) {
  return <section {...props} data-buzz-ui="" className="buzz-content-card" />;
}
