import { Button as BaseButton } from "@base-ui/react/button";
import type { ComponentProps } from "react";
import { Tooltip } from "./Tooltip";

/** Proposed artwork control: the caller owns media layout; the shared control
 * owns activation and keyboard focus without adding a text-button wrapper.
 * A `title` is the shared hint, as on `Button`. */
export function SurfaceButton({
  className,
  title,
  ...props
}: ComponentProps<typeof BaseButton>) {
  const control = (
    <BaseButton
      {...props}
      data-buzz-ui=""
      className={(state) =>
        `buzz-surface-button ${typeof className === "function" ? className(state) : (className ?? "")}`
      }
    />
  );
  return title ? (
    <Tooltip content={title} disableHoverablePopup>
      {control}
    </Tooltip>
  ) : (
    control
  );
}
