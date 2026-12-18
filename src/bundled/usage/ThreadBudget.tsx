import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { ComposerAccessoryProps } from "../../features/conversation/contracts";
import { WarningCircleIcon } from "../../shared/design-system/icons";
import { Button } from "../../shared/design-system/ui/Button";
import { Field } from "../../shared/design-system/ui/Field";
import { InlineHeader } from "../../shared/design-system/ui/Header";
import { Input } from "../../shared/design-system/ui/Input";
import { SettingsGroup } from "../../shared/design-system/ui/SettingsGroup";
import { SwitchPreferenceRow } from "../../shared/design-system/ui/SwitchPreferenceRow";
import {
  budgetWarnings,
  conversationKey,
  DEFAULT_LIMIT_USD,
  dismiss,
  parseLimit,
  setLimit,
  useDismissed,
  useLimit,
} from "./budget-preference";
import { cost } from "./format";
import { sessionsCost, type Total } from "./stats";
import type { TodayStore } from "./today";

type Props = Pick<
  ComposerAccessoryProps,
  "scope" | "channelId" | "threadRootId"
> & {
  /** Reads the agents' sessions over the budget's window. */
  store: TodayStore;
  openUsage: () => void;
};

/** A quiet notice above the composer once this conversation's agent spend
 * passes the viewer's budget. Off until the viewer turns it on in Usage. */
export function ThreadBudget(props: Props) {
  const enabled = budgetWarnings.usePreference();
  // Off reads nothing: only a shown budget starts the store's reads.
  return enabled ? <ThreadBudgetNotice {...props} /> : null;
}

/** What this conversation's sessions cost: a thread's, or a channel's top
 * level when there is no thread. */
export function conversationCost(
  store: TodayStore,
  channelId: string,
  threadRootId: string | undefined,
): Total | undefined {
  const read = store.get();
  if (!read) return undefined;
  const sessions = read.usage.flatMap((agent) =>
    agent.sessions.filter(
      (session) =>
        session.channelId === channelId && session.root === threadRootId,
    ),
  );
  return sessions.length ? sessionsCost(sessions) : undefined;
}

function ThreadBudgetNotice({
  store,
  openUsage,
  scope,
  channelId,
  threadRootId,
}: Props) {
  const read = useSyncExternalStore(store.subscribe, store.get, store.get);
  const limit = useLimit();
  const key = conversationKey(scope, channelId, threadRootId);
  const dismissed = useDismissed(key);
  // A composer showing reads again once the last read is stale.
  useEffect(() => void store.refresh(), [store]);
  const spent = useMemo(
    () => (read ? conversationCost(store, channelId, threadRootId) : undefined),
    [read, store, channelId, threadRootId],
  );
  if (dismissed || spent?.value === undefined || spent.value < limit)
    return null;
  const where = threadRootId ? "thread" : "conversation";
  return (
    <div
      role="status"
      className="flex max-w-full flex-wrap items-center gap-2 px-4 pb-2 text-body-sm text-subtle"
    >
      <WarningCircleIcon size="1rem" aria-hidden="true" />
      <span className="min-w-0 flex-1">
        Agents in this {where} have used {spent.partial ? "about " : ""}
        {cost(spent.value)}, past your {cost(limit)} budget. Consider continuing
        in a fresh thread.
      </span>
      <Button type="button" size="sm" variant="ghost" onClick={openUsage}>
        Change budget
      </Button>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        onClick={() => dismiss(key)}
      >
        Dismiss
      </Button>
    </div>
  );
}

/** Usage's switch and limit for the thread budget warning. */
export function ThreadBudgetSetting() {
  const enabled = budgetWarnings.usePreference();
  const saveError = budgetWarnings.useSaveError();
  const limit = useLimit();
  const [draft, setDraft] = useState<string | null>(null);
  const [limitError, setLimitError] = useState<string | null>(null);
  const value = draft ?? String(limit);
  const parsed = parseLimit(value);
  const save = () => {
    if (draft === null) return;
    if (parsed === null) return;
    setLimitError(
      setLimit(parsed) ? null : "Couldn’t save the budget on this device.",
    );
    setDraft(null);
  };
  return (
    <section className="mt-section-gap">
      <InlineHeader title="Thread budget" />
      <SettingsGroup>
        <SwitchPreferenceRow
          label="Warn when a thread passes a budget"
          description="Shows a dismissible notice above the composer once your agents here have spent the budget in one thread. Counts the last 30 days on this computer. Agents keep working."
          checked={enabled}
          onCheckedChange={budgetWarnings.set}
          feedback={saveError}
        />
      </SettingsGroup>
      {enabled && (
        <SettingsGroup layout="form">
          <Field
            label="Budget per thread (USD)"
            description={`Estimated agent spend before the notice shows. Default: ${cost(DEFAULT_LIMIT_USD)}.`}
            error={
              draft !== null && parsed === null
                ? "Enter an amount above zero."
                : (limitError ?? undefined)
            }
          >
            <Input
              type="number"
              min={0}
              step="any"
              inputMode="decimal"
              value={value}
              onValueChange={setDraft}
              onBlur={save}
              onKeyDown={(event) => {
                if (event.key === "Enter") save();
              }}
            />
          </Field>
        </SettingsGroup>
      )}
    </section>
  );
}
