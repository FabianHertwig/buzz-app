import { describe, expect, it } from "vitest";
import type { ChannelSummary } from "../../features/relay/contracts";
import {
  archiveCountdownChangesAt,
  archiveCountdownLabel,
  archiveDeadline,
} from "./archive-countdown";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const channel = (fields: Partial<ChannelSummary>): ChannelSummary => ({
  id: "c",
  name: "temp",
  activityKnown: true,
  ...fields,
});

describe("archiveDeadline", () => {
  it("counts the lifetime from the last activity, else from creation", () => {
    expect(
      archiveDeadline(
        channel({ ttlSeconds: 3600, createdAt: 100, lastActivityAt: 500 }),
      ),
    ).toBe(4100 * 1000);
    expect(archiveDeadline(channel({ ttlSeconds: 3600, createdAt: 100 }))).toBe(
      3700 * 1000,
    );
  });

  it("never comes before the deadline the relay signed", () => {
    // Made temporary, given a new lifetime, or unarchived long after its last
    // message: the relay restarted the lifetime then.
    const quiet = { ttlSeconds: 7 * 86_400, lastActivityAt: 1_000 };
    const restarted = 1_000 + 30 * 86_400 + 7 * 86_400;
    expect(archiveDeadline(channel({ ...quiet, ttlDeadline: restarted }))).toBe(
      restarted * 1000,
    );
    // Activity after that write moves the deadline on.
    expect(
      archiveDeadline(
        channel({ ...quiet, ttlDeadline: 5_000, lastActivityAt: 9_000 }),
      ),
    ).toBe((9_000 + 7 * 86_400) * 1000);
  });

  it("is unknown for archived channels", () => {
    expect(
      archiveDeadline(
        channel({ ttlSeconds: 3600, lastActivityAt: 100, archived: true }),
      ),
    ).toBeUndefined();
  });

  it("is unknown for ongoing channels and until activity has been read", () => {
    expect(archiveDeadline(channel({ createdAt: 100 }))).toBeUndefined();
    expect(
      archiveDeadline({
        id: "c",
        name: "temp",
        ttlSeconds: 3600,
        createdAt: 100,
      }),
    ).toBeUndefined();
  });
});

describe("archive countdown", () => {
  const deadline = 100 * DAY;
  const label = (remaining: number) =>
    archiveCountdownLabel(deadline, deadline - remaining);
  const changesIn = (remaining: number) =>
    archiveCountdownChangesAt(deadline, deadline - remaining) -
    (deadline - remaining);

  it("stays hidden until three days remain", () => {
    expect(label(3 * DAY + 1)).toBeUndefined();
    expect(label(3 * DAY)).toBe("Archives in 3 days");
    expect(changesIn(7 * DAY)).toBe(4 * DAY);
  });

  it("counts down in one whole unit, rounded down, then says soon", () => {
    expect(label(2 * DAY + 4 * HOUR + 30 * MINUTE)).toBe("Archives in 2 days");
    expect(label(3 * DAY - 1)).toBe("Archives in 2 days");
    expect(label(DAY + 5 * MINUTE)).toBe("Archives in 1 day");
    expect(label(DAY - 1)).toBe("Archives in 23 hours");
    expect(label(3 * HOUR + 20 * MINUTE + 59_000)).toBe("Archives in 3 hours");
    expect(label(HOUR)).toBe("Archives in 1 hour");
    expect(label(12 * MINUTE + 30_000)).toBe("Archives in 12 minutes");
    expect(label(59_000)).toBe("Archives in less than a minute");
    // Past the client's deadline, activity it can't see may keep the channel.
    expect(label(0)).toBe("Archives soon");
    expect(label(-3 * HOUR)).toBe("Archives soon");
  });

  it("changes next when the shown day, hour or minute rolls over", () => {
    expect(changesIn(2 * DAY + 4 * HOUR + 30 * MINUTE)).toBe(
      4 * HOUR + 30 * MINUTE + 1,
    );
    expect(changesIn(3 * HOUR + 20 * MINUTE + 15_000)).toBe(
      20 * MINUTE + 15_001,
    );
    expect(changesIn(12 * MINUTE + 15_000)).toBe(15_001);
    expect(changesIn(30_000)).toBe(30_001);
    expect(changesIn(-1)).toBe(Number.POSITIVE_INFINITY);
  });
});
