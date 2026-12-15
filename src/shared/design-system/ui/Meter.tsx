import { Meter as BaseMeter } from "@base-ui/react/meter";

/** Shows how much of a known capacity is in use. */
export function Meter({
  label,
  value,
  max,
  valueText,
  compact = false,
}: {
  label: string;
  value: number;
  max: number;
  valueText: string;
  compact?: boolean;
}) {
  return (
    <BaseMeter.Root
      render={compact ? <span /> : undefined}
      className="buzz-meter"
      data-buzz-ui=""
      data-compact={compact || undefined}
      value={value}
      max={max}
      aria-label={label}
      aria-valuetext={valueText}
    >
      {!compact && (
        <span className="buzz-meter-value text-label-sm" aria-hidden="true">
          {valueText}
        </span>
      )}
      <BaseMeter.Track render={<span />} className="buzz-meter-track">
        <BaseMeter.Indicator
          render={<span />}
          className="buzz-meter-indicator"
        />
      </BaseMeter.Track>
    </BaseMeter.Root>
  );
}
