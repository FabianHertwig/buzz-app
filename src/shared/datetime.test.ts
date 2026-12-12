// Ported from Buzz desktop desktop/src/shared/lib/datetime.test.mjs.
import { expect, it as test, vi } from "vitest";
import {
  calendarDay,
  formatDayGroupLabel,
  formatItemTimestamp,
  formatUpcomingTimestamp,
  formatFullTimestamp,
  formatCompactTime,
} from "./datetime";
import { setClockPreference } from "./clock-preference";

const assert = {
  equal: (actual: unknown, expected: unknown, message?: string) =>
    expect(actual, message).toBe(expected),
  doesNotMatch: (actual: string, pattern: RegExp, message?: string) =>
    expect(actual, message).not.toMatch(pattern),
  ok: (value: unknown, message?: string) => expect(value, message).toBeTruthy(),
};

/** Local-time unix seconds, so the tests read in the same zone the code uses. */
function at(
  year: number,
  monthIndex: number,
  day: number,
  hour = 12,
  minute = 0,
) {
  return new Date(year, monthIndex, day, hour, minute).getTime() / 1_000;
}

const NOW = at(2026, 6, 30, 14, 30); // Thu Jul 30 2026, 2:30 PM local

test("shares one settings lookup across timestamp styles and rechecks after yielding", async () => {
  await Promise.resolve();
  const settings = vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions");
  const timestamp = at(2026, 6, 30, 9, 5);
  const formatRows = () => {
    for (let i = 0; i < 100; i++) {
      formatDayGroupLabel(timestamp + i, NOW);
      formatItemTimestamp(timestamp + i, { nowSeconds: NOW });
      formatCompactTime(timestamp + i);
      formatFullTimestamp(timestamp + i);
    }
  };
  try {
    formatRows();
    expect(settings).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    formatRows();
    expect(settings).toHaveBeenCalledTimes(2);
  } finally {
    settings.mockRestore();
  }
});

test("the same calendar day reads Today", () => {
  assert.equal(formatDayGroupLabel(at(2026, 6, 30, 9, 5), NOW), "Today");
  // Just after midnight and just before it still count as the same day.
  assert.equal(formatDayGroupLabel(at(2026, 6, 30, 0, 1), NOW), "Today");
  assert.equal(formatDayGroupLabel(at(2026, 6, 30, 23, 59), NOW), "Today");
});

test("the previous calendar day reads Yesterday", () => {
  assert.equal(formatDayGroupLabel(at(2026, 6, 29, 23, 59), NOW), "Yesterday");
  assert.equal(formatDayGroupLabel(at(2026, 6, 29, 0, 0), NOW), "Yesterday");
});

test("Yesterday is a calendar boundary, not a 24-hour window", () => {
  // 15 hours earlier, but the day rolled over: yesterday, not Today.
  const lateLastNight = at(2026, 6, 29, 23, 30);
  assert.equal(formatDayGroupLabel(lateLastNight, NOW), "Yesterday");
  // 22 hours earlier and still the same calendar day: Today.
  const earlyToday = at(2026, 6, 30, 0, 30);
  assert.equal(formatDayGroupLabel(earlyToday, NOW), "Today");
});

test("two to six days back reads as the weekday alone", () => {
  assert.equal(formatDayGroupLabel(at(2026, 6, 28), NOW), "Tuesday");
  assert.equal(formatDayGroupLabel(at(2026, 6, 27), NOW), "Monday");
  assert.equal(formatDayGroupLabel(at(2026, 6, 24), NOW), "Friday");
});

test("seven days back leaves the weekday band, so it can't repeat a name", () => {
  // Same weekday name as today — a weekday label here would be ambiguous.
  assert.equal(formatDayGroupLabel(at(2026, 6, 23), NOW), "Thursday, July 23");
});

test("older dates in the current year omit the year", () => {
  assert.equal(formatDayGroupLabel(at(2026, 5, 20), NOW), "Saturday, June 20");
  assert.equal(formatDayGroupLabel(at(2026, 0, 3), NOW), "Saturday, January 3");
});

test("dates in earlier years include the year", () => {
  assert.equal(formatDayGroupLabel(at(2025, 5, 20), NOW), "June 20, 2025");
  assert.equal(formatDayGroupLabel(at(2022, 7, 22), NOW), "August 22, 2022");
});

test("old dates keep the day, so consecutive dividers stay distinguishable", () => {
  // The standard would collapse these to "Aug 2022"; a group label must
  // identify its own day.
  const labels = [
    formatDayGroupLabel(at(2022, 7, 21), NOW),
    formatDayGroupLabel(at(2022, 7, 22), NOW),
    formatDayGroupLabel(at(2022, 7, 23), NOW),
  ];
  assert.equal(new Set(labels).size, 3, `labels repeated: ${labels}`);
});

test("no label carries an ordinal suffix", () => {
  const probes = [
    at(2026, 6, 30),
    at(2026, 6, 29),
    at(2026, 6, 27),
    at(2026, 5, 1),
    at(2026, 5, 2),
    at(2026, 5, 3),
    at(2026, 5, 11),
    at(2026, 5, 12),
    at(2026, 5, 13),
    at(2026, 5, 21),
    at(2026, 5, 22),
    at(2026, 5, 23),
    at(2025, 5, 20),
  ];
  for (const probe of probes) {
    assert.doesNotMatch(
      formatDayGroupLabel(probe, NOW),
      /\d(?:st|nd|rd|th)\b/,
      `ordinal suffix in ${formatDayGroupLabel(probe, NOW)}`,
    );
  }
});

test("a future timestamp is not labelled with a past weekday", () => {
  // Clock skew, or a relay running ahead. "Tuesday" would read as last Tuesday.
  const nextWeek = at(2026, 7, 4);
  assert.equal(formatDayGroupLabel(nextWeek, NOW), "Tuesday, August 4");
  // Still same-day, so Today remains correct for small skew.
  assert.equal(formatDayGroupLabel(at(2026, 6, 30, 23, 0), NOW), "Today");
});

test("the label follows the current clock, not a captured one", () => {
  const event = at(2026, 6, 30, 9, 0);
  assert.equal(formatDayGroupLabel(event, NOW), "Today");
  // Same event, read a day later.
  assert.equal(formatDayGroupLabel(event, at(2026, 6, 31, 9, 0)), "Yesterday");
});

// ── formatItemTimestamp ─────────────────────────────────────────────────────

test("today is a bare clock time in both modes", () => {
  const today = at(2026, 6, 30, 9, 5);
  assert.equal(formatItemTimestamp(today, { nowSeconds: NOW }), "9:05 AM");
  assert.equal(
    formatItemTimestamp(today, { withTime: true, nowSeconds: NOW }),
    "9:05 AM",
  );
});

test("compact mode drops the time outside today", () => {
  const opts = { nowSeconds: NOW };
  assert.equal(formatItemTimestamp(at(2026, 6, 29, 9, 5), opts), "Yesterday");
  assert.equal(formatItemTimestamp(at(2026, 6, 27, 9, 5), opts), "Monday");
  assert.equal(formatItemTimestamp(at(2026, 5, 20, 9, 5), opts), "Sat, Jun 20");
  assert.equal(
    formatItemTimestamp(at(2025, 5, 20, 9, 5), opts),
    "Jun 20, 2025",
  );
});

test("roomy mode keeps the time at every band, joined with 'at'", () => {
  const opts = { withTime: true, nowSeconds: NOW };
  assert.equal(
    formatItemTimestamp(at(2026, 6, 29, 9, 5), opts),
    "Yesterday at 9:05 AM",
  );
  assert.equal(
    formatItemTimestamp(at(2026, 6, 27, 14, 34), opts),
    "Monday at 2:34 PM",
  );
  assert.equal(
    formatItemTimestamp(at(2026, 5, 20, 14, 34), opts),
    "Sat, Jun 20 at 2:34 PM",
  );
  assert.equal(
    formatItemTimestamp(at(2025, 5, 20, 14, 34), opts),
    "Jun 20, 2025 at 2:34 PM",
  );
});

test("the year is omitted within the current year in both modes", () => {
  for (const withTime of [false, true]) {
    const label = formatItemTimestamp(at(2026, 0, 3, 9, 5), {
      withTime,
      nowSeconds: NOW,
    });
    assert.doesNotMatch(label, /2026/, `current year leaked into "${label}"`);
  }
});

test("no item label carries an ordinal suffix", () => {
  for (const withTime of [false, true]) {
    for (const day of [1, 2, 3, 11, 12, 13, 21, 22, 23, 31]) {
      const label = formatItemTimestamp(at(2026, 0, day, 9, 5), {
        withTime,
        nowSeconds: NOW,
      });
      assert.doesNotMatch(
        label,
        /\d(?:st|nd|rd|th)\b/,
        `ordinal in "${label}"`,
      );
    }
  }
});

test("compact labels stay short enough for a narrow list row", () => {
  for (const probe of [
    at(2026, 6, 30, 14, 34),
    at(2026, 6, 29),
    at(2026, 6, 27),
    at(2026, 5, 20),
    at(2025, 5, 20),
  ]) {
    const label = formatItemTimestamp(probe, { nowSeconds: NOW });
    assert.ok(label.length <= 12, `"${label}" is ${label.length} chars`);
  }
});

test("memoizes the local calendar day without changing midnight semantics", () => {
  const late = new Date(2026, 8, 28, 23, 59, 59);
  const early = new Date(2026, 8, 29, 0, 0, 0);
  for (const date of [late, early, late]) {
    expect(calendarDay(date.getTime() / 1000)).toBe(date.toDateString());
  }
  expect(calendarDay(late.getTime() / 1000)).not.toBe(
    calendarDay(early.getTime() / 1000),
  );
});
test("drops memoized calendar days when the time zone changes", async () => {
  const zone = process.env.TZ;
  const createdAt = Date.UTC(2026, 10, 4, 3) / 1000;
  try {
    process.env.TZ = "America/Los_Angeles";
    expect(calendarDay(createdAt)).toBe("Tue Nov 03 2026");
    // The defaults are checked again after a microtask checkpoint.
    await Promise.resolve();
    process.env.TZ = "Asia/Tokyo";
    expect(calendarDay(createdAt)).toBe("Wed Nov 04 2026");
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});

// ── formatUpcomingTimestamp ─────────────────────────────────────────────────

test("an upcoming time names its day only when it isn't today", () => {
  assert.equal(formatUpcomingTimestamp(at(2026, 6, 30, 15, 0), NOW), "3:00 PM");
  assert.equal(
    formatUpcomingTimestamp(at(2026, 6, 31, 9, 0), NOW),
    "tomorrow at 9:00 AM",
  );
  assert.equal(
    formatUpcomingTimestamp(at(2026, 7, 3, 9, 0), NOW),
    "Monday at 9:00 AM",
  );
  assert.equal(
    formatUpcomingTimestamp(at(2026, 8, 20, 9, 0), NOW),
    "Sun, Sep 20 at 9:00 AM",
  );
  assert.equal(
    formatUpcomingTimestamp(at(2027, 5, 20, 9, 0), NOW),
    "Jun 20, 2027 at 9:00 AM",
  );
});

test("an upcoming time follows the 24-hour clock choice", () => {
  setClockPreference({ hourCycle: "h23" });
  try {
    assert.equal(formatUpcomingTimestamp(at(2026, 6, 30, 15, 0), NOW), "15:00");
    assert.equal(
      formatUpcomingTimestamp(at(2026, 6, 31, 9, 5), NOW),
      "tomorrow at 09:05",
    );
  } finally {
    setClockPreference({ hourCycle: "system" });
  }
});
