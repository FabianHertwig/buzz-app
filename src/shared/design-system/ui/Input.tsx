import { Input as BaseInput } from "@base-ui/react/input";
import type { ComponentProps } from "react";
import { bool, int, oneOf, pluginProps, str, valueFn } from "../plugin-props";

export type InputProps = Omit<ComponentProps<typeof BaseInput>, "className"> & {
  controlSize?: "sm" | "md";
  /** Larger text for a prominent value such as a composed address. */
  textSize?: "default" | "large";
  /** `title` sets the value as a page title with no field around it. */
  appearance?: "field" | "title" | "heading";
  /** `panel` stands out from a page rather than a panel. */
  surface?: "inset" | "panel";
};
export function Input({
  controlSize = "md",
  textSize = "default",
  appearance = "field",
  surface = "inset",
  ...props
}: InputProps) {
  return (
    <BaseInput
      {...props}
      data-buzz-ui=""
      data-size={controlSize}
      data-text-size={textSize === "large" ? "large" : undefined}
      data-appearance={appearance === "field" ? undefined : appearance}
      data-surface={surface === "panel" ? surface : undefined}
      className="buzz-input"
    />
  );
}

export const plugin = pluginProps<InputProps>()({
  value: str,
  defaultValue: str,
  onValueChange: valueFn,
  type: oneOf("text", "password"),
  placeholder: str,
  name: str,
  id: str,
  disabled: bool.or(false),
  readOnly: bool.or(false),
  maxLength: int,
  "aria-label": str,
});
