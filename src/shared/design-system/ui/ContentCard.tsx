import { Button as BaseButton } from "@base-ui/react/button";
import type { ComponentProps } from "react";
import { Tooltip } from "./Tooltip";

type Bleed = {
  /** The content is the card: it runs to the card's edge, which clips it to
   * the card's corners, and the card takes its container's width. For a card
   * that is all artwork, such as someone's profile. */
  bleed?: boolean | undefined;
};
type ContentCardProps =
  | ({ as?: "a" | undefined } & Omit<ComponentProps<"a">, "className"> & Bleed)
  | ({ as: "button" } & Omit<ComponentProps<typeof BaseButton>, "className"> &
      Bleed)
  | ({ as: "div" } & Omit<ComponentProps<"div">, "className"> & Bleed);

/**
 * A card inside content, such as a link preview under a message. The card
 * owns its surface, edge, padding, hover and focus ring; the caller owns what
 * goes inside it. It is a link by default. `as="button"` opens something in
 * the app, and its `title` is the shared hint, as on `Button`; `as="div"`
 * frames content that opens nothing. Children that sit against the card's
 * corner, like a thumbnail, take `--content-card-inner-radius` so the corners
 * nest.
 */
export function ContentCard({ bleed, ...props }: ContentCardProps) {
  const shared = {
    "data-buzz-ui": "",
    "data-bleed": bleed ? "" : undefined,
    className: "buzz-content-card",
  };
  if (props.as === "button") {
    const { as: _, title, ...rest } = props;
    const control = <BaseButton {...rest} {...shared} />;
    return title ? (
      <Tooltip content={title} disableHoverablePopup>
        {control}
      </Tooltip>
    ) : (
      control
    );
  }
  if (props.as === "div") {
    const { as: _, ...rest } = props;
    return <div {...rest} {...shared} />;
  }
  const { as: _, ...rest } = props;
  return <a {...rest} {...shared} />;
}
