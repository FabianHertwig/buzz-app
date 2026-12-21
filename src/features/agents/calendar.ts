export const WEEKDAYS = [
  "sun",
  "mon",
  "tue",
  "wed",
  "thu",
  "fri",
  "sat",
] as const;
export type Weekday = (typeof WEEKDAYS)[number];

/** Local wall-clock recurrence: every day, or only on `days`, at `time` in `time_zone`. */
export type CalendarSchedule = Readonly<{
  time: string;
  days?: readonly Weekday[];
  time_zone: string;
}>;

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DAY_MS = 86_400_000;
const formats = new Map<string, Intl.DateTimeFormat>();

function format(timeZone: string) {
  let found = formats.get(timeZone);
  if (!found) {
    found = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formats.set(timeZone, found);
  }
  return found;
}

/** The wall clock in `timeZone` at `ms`, read as if it were UTC. */
function wallClock(ms: number, timeZone: string) {
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((found) => found.type === type)?.value);
  const parts = format(timeZone).formatToParts(ms);
  return Date.UTC(
    part("year"),
    part("month") - 1,
    part("day"),
    part("hour"),
    part("minute"),
    part("second"),
  );
}
const offset = (ms: number, timeZone: string) => wallClock(ms, timeZone) - ms;

/** The first instant whose wall clock reads `wall`; a time skipped by a
 * transition moves forward by the gap. */
function instant(wall: number, timeZone: string) {
  const before = wall - offset(wall - DAY_MS, timeZone);
  const after = wall - offset(wall + DAY_MS, timeZone);
  const valid = [before, after].filter(
    (ms) => wallClock(ms, timeZone) === wall,
  );
  return valid.length ? Math.min(...valid) : before;
}

export function validTimeZone(timeZone: string) {
  try {
    format(timeZone);
    return true;
  } catch {
    return false;
  }
}
/** Whether `timeZone` is an IANA name or link spelled as in the database,
 * as NIP-AP requires on the relay. `validTimeZone` stays looser, because
 * Stable stored what Intl accepts locally (offsets, any case).
 * Intl gives no list of every link, so this checks the spelling two ways:
 * every part of an IANA name starts with a capital letter (`America/New_York`,
 * `US/Eastern`, `Etc/GMT+8`, `UTC`), which refuses `us/eastern`, and a value
 * that differs from Intl's resolved name only by case is refused. Only odd
 * capitals inside a part (`US/EASTERN`) still pass. No IANA name starts with
 * `+` or `-`, so a value that does is an offset. */
export function ianaTimeZone(timeZone: string) {
  if (/^[+-]/.test(timeZone) || !validTimeZone(timeZone)) return false;
  if (!timeZone.split("/").every((part) => /^[A-Z]/.test(part))) return false;
  const resolved = format(timeZone).resolvedOptions().timeZone;
  return (
    resolved === timeZone || resolved.toLowerCase() !== timeZone.toLowerCase()
  );
}
/** The most common real zone for each offset IANA has no fixed-offset name
 * for, one without daylight saving where there is one. -03:30, +10:30 and
 * +12:45 have none, so a timer moved to St John's, Lord Howe or Chatham
 * runs 30 minutes or an hour later for part of each year. */
const PART_HOUR_ZONES: Readonly<Record<string, string>> = {
  "-09:30": "Pacific/Marquesas",
  "-03:30": "America/St_Johns",
  "+03:30": "Asia/Tehran",
  "+04:30": "Asia/Kabul",
  "+05:30": "Asia/Kolkata",
  "+05:45": "Asia/Kathmandu",
  "+06:30": "Asia/Yangon",
  "+08:45": "Australia/Eucla",
  "+09:30": "Australia/Darwin",
  "+10:30": "Australia/Lord_Howe",
  "+12:45": "Pacific/Chatham",
};
/** `timeZone`, one Intl accepts, as the IANA name the relay requires
 * (`ianaTimeZone`): a name in any case becomes the name Intl resolves it to,
 * a whole-hour offset its `Etc/GMT` name (whose sign IANA flips), and any
 * other offset the most common real zone with it, else the nearest whole
 * hour. Throws for any other value, so nothing moves to a zone that runs at
 * other times. */
export function relayTimeZone(timeZone: string): string {
  if (ianaTimeZone(timeZone)) return timeZone;
  const resolved = format(timeZone).resolvedOptions().timeZone;
  const offset = /^([+-])(\d\d):(\d\d)$/.exec(resolved);
  if (!offset) {
    if (ianaTimeZone(resolved)) return resolved;
    throw new Error(`The time zone ${timeZone} has no IANA name`);
  }
  const known = PART_HOUR_ZONES[resolved];
  if (known) return known;
  const [, sign, hours, minutes] = offset;
  const hour = Math.min(
    14,
    Math.max(
      -12,
      (sign === "-" ? -1 : 1) *
        Math.round(Number(hours) + Number(minutes) / 60),
    ),
  );
  if (hour === 0) return "UTC";
  return `Etc/GMT${hour > 0 ? "-" : "+"}${Math.abs(hour)}`;
}
export const validTime = (time: string) => TIME.test(time);

/** The first occurrence strictly after `after` (Unix seconds). */
export function nextCalendarOccurrence(
  schedule: CalendarSchedule,
  after: number,
) {
  const [, hours, minutes] = TIME.exec(schedule.time) ?? [];
  const today = new Date(wallClock(after * 1000, schedule.time_zone));
  // A time skipped at midnight moves into the next date, so the previous
  // date's occurrence can still be ahead.
  for (let day = -1; day <= 8; day++) {
    const date = Date.UTC(
      today.getUTCFullYear(),
      today.getUTCMonth(),
      today.getUTCDate() + day,
      Number(hours),
      Number(minutes),
    );
    const weekday = WEEKDAYS[new Date(date).getUTCDay()] as Weekday;
    if (schedule.days && !schedule.days.includes(weekday)) continue;
    const at = Math.floor(instant(date, schedule.time_zone) / 1000);
    if (at > after) return at;
  }
  throw new Error("A calendar schedule has no occurrence within a week");
}

/** Whether two schedules name the same times: `days` is a set, and absent
 * means every day, so a writer's order or spelling of it changes nothing. */
export const sameSchedule = (
  a: CalendarSchedule | undefined,
  b: CalendarSchedule | undefined,
) =>
  a === b ||
  (!!a &&
    !!b &&
    a.time === b.time &&
    a.time_zone === b.time_zone &&
    runsOn(a) === runsOn(b));
const runsOn = (schedule: CalendarSchedule) =>
  WEEKDAYS.filter(
    (day) => !schedule.days || schedule.days.includes(day),
  ).join();

export function describeCalendar(schedule: CalendarSchedule) {
  const days =
    !schedule.days || schedule.days.length === 7
      ? "Daily"
      : WEEKDAYS.filter((day) => schedule.days?.includes(day))
          .map((day) => day.charAt(0).toUpperCase() + day.slice(1))
          .join(", ");
  return `${days} at ${schedule.time} (${schedule.time_zone})`;
}
