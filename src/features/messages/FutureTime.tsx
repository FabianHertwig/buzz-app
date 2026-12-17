import { useState } from "react";
import { Button } from "../../shared/design-system/ui/Button";
import { DateTimePicker } from "../../shared/design-system/ui/DateTimePicker";
import {
  PopoverPopup,
  PopoverRoot,
  PopoverTitle,
} from "../../shared/design-system/ui/Popover";
import styles from "./FutureTime.module.css";

const nowSeconds = () => Math.floor(Date.now() / 1000);

const STEP_MINUTES = 15;

/** An hour from now, on the next whole `STEP_MINUTES`. */
function defaultTime(now: number) {
  const date = new Date((now + 3600) * 1000);
  const minutes = date.getMinutes() + (date.getSeconds() ? 1 : 0);
  date.setMinutes(Math.ceil(minutes / STEP_MINUTES) * STEP_MINUTES, 0, 0);
  return date;
}

/** The local time zone's everyday name ("Eastern Time"), or its zone id. */
function zoneName(at: Date) {
  for (const timeZoneName of ["longGeneric", "short"] as const) {
    try {
      const name = new Intl.DateTimeFormat([], { timeZoneName })
        .formatToParts(at)
        .find((part) => part.type === "timeZoneName")?.value;
      if (name) return name;
    } catch {
      // An older engine without this style tries the next one.
    }
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export type FutureTime = Readonly<{
  value: Date;
  change(next: Date): void;
  /** `value` in unix seconds. */
  at: number;
  valid: boolean;
  min: Date;
  max: Date | undefined;
  maxAhead: number | undefined;
}>;

/** A time being chosen, valid while it is ahead and within `maxAhead`
 * seconds. It starts at `initial`, kept to the second, when that is in range,
 * and otherwise an hour out on the next quarter hour. With `keepInitial`, an
 * `initial` that has passed is kept and stays valid until it is changed, so
 * a form can save its other fields without moving an overdue time. */
export function useFutureTime({
  initial,
  maxAhead,
  keepInitial = false,
}: {
  initial?: number | undefined;
  maxAhead?: number | undefined;
  keepInitial?: boolean;
}): FutureTime {
  const [opened] = useState(nowSeconds);
  const inRange = (at: number, now: number) =>
    at > now && (maxAhead === undefined || at <= now + maxAhead);
  const kept =
    initial !== undefined && (keepInitial || inRange(initial, opened))
      ? initial
      : undefined;
  const [value, setValue] = useState(() =>
    kept !== undefined ? new Date(kept * 1000) : defaultTime(opened),
  );
  const at = Math.floor(value.getTime() / 1000);
  return {
    value,
    change: setValue,
    at,
    valid: (keepInitial && at === kept) || inRange(at, nowSeconds()),
    min: new Date((opened + 60) * 1000),
    max:
      maxAhead === undefined ? undefined : new Date((opened + maxAhead) * 1000),
    maxAhead,
  };
}

/** The calendar and time list for a `FutureTime`. */
export function FutureTimePicker({
  time,
  label,
  disabled = false,
  layout = "inline",
  onChange,
}: {
  time: FutureTime;
  /** Names the calendar and time controls. */
  label: string;
  disabled?: boolean;
  /** Compact opens the calendar from a day button. */
  layout?: "inline" | "compact";
  /** Runs after each change, for example to clear an error. */
  onChange?: () => void;
}) {
  return (
    <DateTimePicker
      value={time.value}
      onChange={(next) => {
        time.change(next);
        onChange?.();
      }}
      min={time.min}
      max={time.max}
      step={STEP_MINUTES}
      label={label}
      disabled={disabled}
      layout={layout}
    />
  );
}

/** A line that reads a `FutureTime` back, such as "Sends Fri, Dec 18, 9:00 AM
 * · Eastern Time", or asks for a time it can use. */
export function FutureTimeSummary({
  time,
  verb,
}: {
  time: FutureTime;
  /** Leads the line, such as "Sends". */
  verb: string;
}) {
  const { value, valid, maxAhead } = time;
  return (
    <p role="status" className={`text-body-sm text-subtle ${styles.summary}`}>
      {valid
        ? `${verb} ${value.toLocaleString([], {
            weekday: "short",
            month: "short",
            day: "numeric",
            hour: "numeric",
            minute: "2-digit",
          })} · ${zoneName(value)}`
        : maxAhead === undefined
          ? "Choose a time in the future."
          : `Choose a time in the future, within ${Math.floor(maxAhead / 86_400)} days.`}
    </p>
  );
}

/** Choose a future time, inside a popover anchored to the control that asked. */
export function FutureTimePopover({
  anchor,
  side = "top",
  align = side === "top" ? "start" : "center",
  open,
  onOpenChange,
  title,
  label,
  verb,
  confirmLabel,
  initial,
  maxAhead,
  confirm,
}: {
  anchor: Element | null;
  /** Where it opens from its anchor: above a composer, beside a row, below a
   * button. */
  side?: "top" | "left" | "bottom";
  align?: "start" | "center" | "end";
  open: boolean;
  onOpenChange(open: boolean): void;
  title: string;
  /** Names the calendar and time controls, such as "Send". */
  label: string;
  /** Leads the summary line, such as "Sends". */
  verb: string;
  confirmLabel: string;
  /** Kept to the second when it is still in range and left untouched. */
  initial?: number | undefined;
  maxAhead?: number | undefined;
  /** Closes on success; a thrown error stays in the popover. */
  confirm(at: number): Promise<void> | void;
}) {
  return (
    <PopoverRoot open={open} onOpenChange={onOpenChange}>
      <PopoverPopup
        anchor={anchor}
        side={side}
        align={align}
        size="fit"
        data-future-time-popover=""
      >
        <FutureTimeForm
          title={title}
          label={label}
          verb={verb}
          confirmLabel={confirmLabel}
          initial={initial}
          maxAhead={maxAhead}
          close={() => onOpenChange(false)}
          confirm={confirm}
        />
      </PopoverPopup>
    </PopoverRoot>
  );
}

function FutureTimeForm({
  title,
  label,
  verb,
  confirmLabel,
  initial,
  maxAhead,
  close,
  confirm,
}: {
  title: string;
  label: string;
  verb: string;
  confirmLabel: string;
  initial?: number | undefined;
  maxAhead?: number | undefined;
  close(): void;
  confirm(at: number): Promise<void> | void;
}) {
  const time = useFutureTime({ initial, maxAhead });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const { at, valid } = time;
  const submit = async () => {
    if (!valid || pending) return;
    setPending(true);
    setError(undefined);
    try {
      await confirm(at);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      setPending(false);
    }
  };
  return (
    <form
      className={styles.popover}
      onSubmit={(event) => {
        event.preventDefault();
        // Opened from inside another form, such as a composer, its submit
        // must not reach that form through the portal.
        event.stopPropagation();
        void submit();
      }}
    >
      <PopoverTitle>{title}</PopoverTitle>
      <FutureTimePicker
        time={time}
        label={label}
        disabled={pending}
        onChange={() => setError(undefined)}
      />
      <FutureTimeSummary time={time} verb={verb} />
      {error && (
        <p role="alert" className="text-body-sm text-danger">
          {error}
        </p>
      )}
      <div className={styles.popoverActions}>
        <Button size="sm" disabled={pending} onClick={close}>
          Cancel
        </Button>
        <Button
          type="submit"
          size="sm"
          variant="prominent"
          loading={pending}
          disabled={pending || !valid}
        >
          {confirmLabel}
        </Button>
      </div>
    </form>
  );
}
