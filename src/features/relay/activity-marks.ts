/**
 * How this window's marks relate to the ones a closed window left saved: which
 * of them conflict, which is newer, and which a clear made stale. A mark
 * carries the time it was made, so windows (which share a clock) agree on
 * "newer" without a shared counter that a cleared partition would lose.
 */

import type { ReadIntent } from "./activity-api";
import type { SavedIntent } from "./activity-storage";

/** A mark's scope, whether or not the list has its row. */
export const scopeKey = (intent: ReadIntent) =>
  `${intent.target.channelId}/${intent.target.rootId ?? ""}`;

const hasMessage = (intent: ReadIntent) =>
  "messageId" in intent && intent.messageId !== undefined;

/** Resending `earlier` after `later` would undo it, per the contract's
 * intent rules: a read position only moves forward, `mark_unread` only
 * back. So only an unread and a read cross: a catch-up clears an earlier
 * Mark as unread, and a Mark as unread undoes an earlier catch-up, or an
 * earlier mention read when it unreads from a message. A mention read never
 * stands in for an earlier Mark as unread from it, which also brings back
 * the messages after it. Anything else lands
 * the same in either order (an older catch-up never moves a newer one back),
 * so it stays owed. */
export function covers(later: ReadIntent, earlier: ReadIntent) {
  if (scopeKey(later) !== scopeKey(earlier)) return false;
  if (later.type === "mark_through") return earlier.type === "mark_unread";
  if (later.type !== "mark_unread") return false;
  return (
    earlier.type === "mark_through" ||
    (earlier.type === "mark_read" && later.messageId !== undefined)
  );
}

/** The latest mark of each kind this window made or took over, when each was
 * made, and when `clear` last ran. */
export class MarkLedger {
  /** By scope: a mark a closed window left unanswered may predate one of
   * these, and is not sent after it when they conflict. */
  private readonly marks = new Map<string, ReadIntent[]>();
  /** A saved mark carries its time to the window that adopts it. */
  private readonly times = new WeakMap<ReadIntent, number>();
  /** Marks saved before a clear are from before the access change, and no
   * start sends them. */
  private clearedAt: number | undefined;

  constructor(private readonly now: () => number) {}

  /** When this window made or took over `intent`, if it did. */
  madeAt(intent: ReadIntent) {
    return this.times.get(intent);
  }

  clear() {
    this.clearedAt = this.now();
  }

  /** Whether a saved mark is still this window's to send. A read's late take
   * (`late`) leaves one that a mark this window made since supersedes: they
   * conflict (`covers`) and this window's is not older. */
  keeps({ intent, at }: SavedIntent, late: boolean) {
    if (this.beforeClear(at)) return false;
    if (!late) return true;
    return !(this.marks.get(scopeKey(intent)) ?? []).some(
      (mine) => covers(mine, intent) && !this.older(mine, at),
    );
  }

  /** Whether a mark made at `at` is from before the last clear; one with no
   * time is taken to be. */
  private beforeClear(at: number | undefined) {
    if (this.clearedAt === undefined) return false;
    return at === undefined || at < this.clearedAt;
  }

  /** Whether `mine` was made before `at`; with no time to compare, it is not,
   * so this window's mark is the one that stays. */
  private older(mine: ReadIntent, at: number | undefined) {
    return at !== undefined && (this.times.get(mine) ?? -1) < at;
  }

  /** The `outstanding` marks that a newer taken one conflicts with: sent
   * after the taken one, they would undo it. */
  supersededBy(
    outstanding: readonly ReadIntent[],
    taken: readonly SavedIntent[],
  ) {
    return new Set(
      outstanding.filter((mine) =>
        taken.some(
          ({ intent, at }) => covers(intent, mine) && this.older(mine, at),
        ),
      ),
    );
  }

  /** Records a mark as this window's latest of its kind in its scope, unless
   * a newer one of that kind is already recorded. */
  remember(intent: ReadIntent, at: number | undefined) {
    const scope = scopeKey(intent);
    const marks = this.marks.get(scope) ?? [];
    const kind = (other: ReadIntent) =>
      other.type === intent.type && hasMessage(other) === hasMessage(intent);
    const newer = marks.some(
      (other) => kind(other) && (this.times.get(other) ?? -1) > (at ?? -1),
    );
    // Its time goes with it either way: it is saved again with the mark.
    if (at !== undefined) this.times.set(intent, at);
    if (newer) return;
    this.marks.set(scope, [...marks.filter((other) => !kind(other)), intent]);
  }
}
