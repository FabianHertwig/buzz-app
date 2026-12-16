import { Slider as BaseSlider } from "@base-ui/react/slider";
import type { CSSProperties } from "react";

export type SliderOption<T extends string> = {
  value: T;
  label: string;
};

/** A choice among a few ordered steps, such as sizes, shown as a slider.
 * Base UI owns dragging and keyboard behavior; the current step's name is
 * shown beside the track and announced as the value. */
type SliderProps<T extends string> = {
  /** At least two steps, smallest first. */
  options: readonly SliderOption<T>[];
  value: T;
  disabled?: boolean;
  onValueChange(value: T): void;
  "aria-describedby"?: string | undefined;
} & (
  | { label: string; "aria-labelledby"?: never }
  /** A visible title elsewhere, such as a PreferenceRow's, names the control. */
  | { label?: never; "aria-labelledby": string }
);

export function Slider<T extends string>({
  label,
  options,
  value,
  disabled,
  onValueChange,
  "aria-labelledby": labelledBy,
  "aria-describedby": describedBy,
}: SliderProps<T>) {
  const last = Math.max(options.length - 1, 1);
  const index = Math.max(
    options.findIndex((option) => option.value === value),
    0,
  );
  const current = options[index];
  return (
    <div data-buzz-ui="" className="buzz-slider">
      <BaseSlider.Root
        className="buzz-slider-root"
        value={index}
        min={0}
        max={last}
        step={1}
        disabled={disabled}
        onValueChange={(next) => {
          const option = options[Math.round(next)];
          if (option && option.value !== value) onValueChange(option.value);
        }}
      >
        <BaseSlider.Control className="buzz-slider-control">
          <BaseSlider.Track className="buzz-slider-track">
            <BaseSlider.Indicator className="buzz-slider-indicator" />
            {options.map((option, step) => (
              <span
                key={option.value}
                aria-hidden="true"
                className="buzz-slider-step"
                data-filled={step <= index || undefined}
                style={{ "--slider-step": step / last } as CSSProperties}
              />
            ))}
            <BaseSlider.Thumb
              className="buzz-slider-thumb"
              aria-label={label}
              aria-labelledby={labelledBy}
              aria-describedby={describedBy}
              getAriaValueText={(_formatted, step) =>
                options[Math.round(step)]?.label ?? ""
              }
            />
          </BaseSlider.Track>
        </BaseSlider.Control>
      </BaseSlider.Root>
      {/* Every name shares one cell, so the track holds still between steps. */}
      <span aria-hidden="true" className="buzz-slider-value text-body-sm">
        {options.map((option) => (
          <span
            key={option.value}
            data-current={option === current || undefined}
          >
            {option.label}
          </span>
        ))}
      </span>
    </div>
  );
}
