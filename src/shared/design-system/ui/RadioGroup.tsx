import { Field as BaseField } from "@base-ui/react/field";
import { RadioGroup as BaseRadioGroup } from "@base-ui/react/radio-group";
import { Radio as BaseRadio } from "@base-ui/react/radio";
import { useId, type ComponentProps, type ReactNode } from "react";
import { CheckIcon } from "../icons";
import {
  bool,
  derive,
  fn,
  node,
  oneOf,
  pluginProps,
  records,
  str,
  validator,
} from "../plugin-props";

/** Compose inside Field so each Radio has its own labelled Field.Item. */
export function RadioGroup<Value>({
  children,
  size = "md",
  ...props
}: Omit<BaseRadioGroup.Props<Value>, "className"> & { size?: "sm" | "md" }) {
  return (
    <BaseRadioGroup
      {...props}
      data-buzz-ui=""
      data-size={size}
      className="buzz-radio-group"
    >
      {children}
    </BaseRadioGroup>
  );
}

export function Radio({
  label,
  description,
  variant = "default",
  size = "md",
  id,
  ...props
}: Omit<ComponentProps<typeof BaseRadio.Root>, "className" | "children"> & {
  label: ReactNode;
  description?: ReactNode;
  variant?: "default" | "card" | "tile" | "row";
  size?: "sm" | "md";
}) {
  const generatedId = useId();
  const controlId = id ?? generatedId;
  const descriptionId = `${controlId}-description`;
  return (
    <BaseField.Item>
      <label
        className="buzz-choice"
        data-variant={variant}
        data-size={size}
        htmlFor={controlId}
      >
        <BaseRadio.Root
          {...props}
          id={controlId}
          aria-labelledby={props["aria-labelledby"] ?? `${controlId}-label`}
          aria-describedby={
            [props["aria-describedby"], description ? descriptionId : undefined]
              .filter(Boolean)
              .join(" ") || undefined
          }
          data-buzz-ui=""
          className="buzz-radio"
          data-variant={variant}
          data-size={size}
        >
          {variant === "row" ? (
            <BaseRadio.Indicator className="buzz-radio-check">
              <CheckIcon aria-hidden="true" />
            </BaseRadio.Indicator>
          ) : (
            variant !== "tile" && (
              <BaseRadio.Indicator className="buzz-radio-indicator" />
            )
          )}
        </BaseRadio.Root>
        <span>
          <span id={`${controlId}-label`} className="buzz-choice-label">
            {label}
          </span>
          {description && (
            <span id={descriptionId} className="buzz-choice-description">
              {description}
            </span>
          )}
        </span>
      </label>
    </BaseField.Item>
  );
}

/** The adapter puts the group in a Field, which each Radio needs. */
export const plugin = pluginProps<ComponentProps<typeof RadioGroup<string>>>()({
  "aria-label": str.or(""),
  value: str,
  defaultValue: str,
  onValueChange: validator((value) => {
    const onValueChange = fn(value);
    return (
      onValueChange &&
      ((next: unknown) => {
        if (typeof next === "string") onValueChange(next);
      })
    );
  }),
  disabled: bool.or(false),
  name: str,
  size: oneOf("sm", "md").or("md"),
  children: derive(["options", "variant", "size"], (props) => {
    const variant =
      oneOf("default", "card", "tile", "row")(props.variant) ?? "default";
    const size = oneOf("sm", "md")(props.size) ?? "md";
    return records(props.options).map((option) => {
      const value = str(option.value);
      if (value === undefined) return null;
      return (
        <Radio
          key={value}
          value={value}
          label={node(option.label)}
          description={node(option.description)}
          disabled={option.disabled === true}
          variant={variant}
          size={size}
        />
      );
    });
  }),
});
