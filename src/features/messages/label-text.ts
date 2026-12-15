import { Children, isValidElement, type ReactNode } from "react";

/** Plain text of rendered Markdown children, such as a formatted link label. */
export const labelText = (
  children: ReactNode,
  includeImageAlt = false,
): string =>
  Children.toArray(children)
    .map((child) =>
      isValidElement<{ children?: ReactNode; alt?: string }>(child)
        ? ((includeImageAlt ? child.props.alt : undefined) ??
          labelText(child.props.children, includeImageAlt))
        : String(child),
    )
    .join("");
