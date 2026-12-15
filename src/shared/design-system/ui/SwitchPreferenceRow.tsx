import { useId, type ComponentProps, type ReactNode } from "react";
import { PreferenceRow } from "./PreferenceRow";
import { Switch } from "./Switch";
import { bool, node, pluginProps, str, valueFn } from "../plugin-props";

export function SwitchPreferenceRow({
  variant = "default",
  icon,
  label,
  description,
  feedback,
  id,
  "aria-label": ariaLabel,
  "aria-describedby": ariaDescribedBy,
  ...props
}: {
  variant?: "default" | "search";
  icon?: ReactNode;
  label: string;
  description?: string;
  feedback?: ReactNode;
  "aria-label"?: string;
} & Omit<ComponentProps<typeof Switch>, "label" | "aria-label">) {
  const generatedId = useId();
  const controlId = id ?? generatedId;
  return (
    <PreferenceRow
      variant={variant}
      icon={icon}
      title={label}
      subtitle={description}
      feedback={feedback}
      controlId={controlId}
      accessibleTitle={ariaLabel}
      disabled={props.disabled}
      trailing={(labelProps) => {
        const describedBy =
          [labelProps["aria-describedby"], ariaDescribedBy]
            .filter(Boolean)
            .join(" ") || undefined;
        return (
          <Switch
            {...props}
            {...labelProps}
            id={controlId}
            aria-label={ariaLabel ?? label}
            aria-describedby={describedBy}
          />
        );
      }}
    />
  );
}

export const plugin = pluginProps<ComponentProps<typeof SwitchPreferenceRow>>()(
  {
    label: str.or(""),
    description: str,
    icon: node,
    feedback: node,
    checked: bool,
    defaultChecked: bool,
    onCheckedChange: valueFn,
    disabled: bool.or(false),
    name: str,
    id: str,
    "aria-label": str,
  },
);
