import { useEffect, useState, useSyncExternalStore } from "react";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { Button } from "../../shared/design-system/ui/Button";
import {
  PopoverPopup,
  PopoverRoot,
  PopoverTitle,
  PopoverTrigger,
} from "../../shared/design-system/ui/Popover";
import { cost } from "./format";
import { conversationCost, dayStart, type Total } from "./stats";
import type { TodayStore } from "./today";
import styles from "./Usage.module.css";

/** Agents the card lists before it points to Usage for the rest. */
export const SHOWN_AGENTS = 5;

/** A cost as shown: `—` when unknown, `~` before it when some went uncounted. */
const shown = (total: Total) =>
  total.value === undefined
    ? "—"
    : `${total.partial ? "~" : ""}${cost(total.value)}`;
/** The same, spelled out for an accessible name. */
const spoken = (total: Total) =>
  total.value === undefined
    ? "unknown"
    : `${total.partial ? "about " : ""}${cost(total.value)}`;

/** Today's estimated spend of the viewer's agents on this computer, in the
 * composer, with each agent's share a click away. */
export function TodaySpend({
  store,
  openUsage,
  channelId,
  threadRootId,
}: {
  store: TodayStore;
  openUsage: () => void;
  /** The composer's conversation: its share of today shows first. */
  channelId?: string | undefined;
  threadRootId?: string | undefined;
}) {
  const today = useSyncExternalStore(store.subscribe, store.get, store.get);
  const [open, setOpen] = useState(false);
  // A composer coming into view reads again once the last read is stale.
  // The store watches agents, turns, the window and midnight while shown.
  useEffect(() => {
    void store.refresh();
  }, [store]);
  // Nothing shows before the first read, or without an agent here to read.
  if (!today?.agents) return null;
  const { result } = today;
  const where = threadRootId ? "This thread" : "This channel";
  // Only a conversation agents spent in today leads the pill: otherwise
  // it shows today's total alone, as before.
  const spentHere = channelId
    ? conversationCost(
        today.usage,
        channelId,
        threadRootId,
        dayStart(today.now),
      )
    : undefined;
  // A read that failed, or a cost left unknown, makes today's total
  // partial; the conversation's share is then uncertain too.
  const here = spentHere?.value
    ? { ...spentHere, partial: spentHere.partial || result.cost.partial }
    : undefined;
  const listed = result.agents.slice(0, SHOWN_AGENTS);
  const more = result.agents.length - listed.length;
  const usage = () => {
    setOpen(false);
    openUsage();
  };
  return (
    <PopoverRoot
      open={open}
      onOpenChange={(next) => {
        if (next) void store.refresh();
        setOpen(next);
      }}
    >
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            size="xs"
            aria-label={
              here
                ? `Estimated agent spend today: ${where.toLowerCase()} ${spoken(here)}, all ${spoken(result.cost)}`
                : `Estimated agent spend today: ${spoken(result.cost)}`
            }
          >
            {here ? (
              <span className={styles.spendStack}>
                <span className={styles.spendHere}>{shown(here)}</span>
                <span className={styles.spendAll}>
                  Today {shown(result.cost)}
                </span>
              </span>
            ) : (
              <>
                <span className={styles.label}>Today</span>
                <span className={styles.spendAmount}>{shown(result.cost)}</span>
              </>
            )}
          </Button>
        }
      />
      <PopoverPopup side="top" align="end" size="fit" padding="list">
        <div className={styles.spendHeader}>
          <PopoverTitle>Today</PopoverTitle>
          <span className={styles.spendTotal}>{shown(result.cost)}</span>
        </div>
        {here && (
          <div className={styles.spendRow}>
            <span />
            <span className={styles.name}>{where}</span>
            <span className={styles.spendAmount}>{shown(here)}</span>
          </div>
        )}
        {listed.length > 0 && (
          <ul className={styles.spendList} aria-label="By agent">
            {listed.map((entry) => (
              <li
                key={`${entry.agent.key}:${entry.harness}`}
                className={styles.spendRow}
                aria-label={`${entry.agent.name}, ${spoken(entry.cost)}`}
              >
                <Avatar
                  src={entry.agent.picture}
                  alt=""
                  fallback={entry.agent.name}
                  size="small"
                  shape="squircle"
                />
                <span className={styles.name}>{entry.agent.name}</span>
                <span className={styles.spendAmount}>{shown(entry.cost)}</span>
              </li>
            ))}
            {more > 0 && (
              <li className={`${styles.spendRow} ${styles.spendMore}`}>
                {more} more
              </li>
            )}
          </ul>
        )}
        <div className={styles.spendFooter}>
          <span className={styles.label}>Estimated at list prices</span>
          <Button variant="link" size="caption" onClick={usage}>
            Open Usage
          </Button>
        </div>
      </PopoverPopup>
    </PopoverRoot>
  );
}
