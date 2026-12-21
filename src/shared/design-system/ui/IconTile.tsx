import type { ComponentProps, ReactNode } from "react";

/** Says what kind of thing something is with an icon, or how many with a
 * number, in one quiet square. `Avatar` shows who; this never holds a face. */
export function IconTile({
  children,
  size = "default",
  ...props
}: {
  children: ReactNode;
  size?: "small" | "default";
} & Pick<ComponentProps<"span">, "title" | "aria-hidden">) {
  return (
    <span
      {...props}
      data-buzz-ui=""
      className="buzz-icon-tile"
      data-size={size}
    >
      {children}
    </span>
  );
}
