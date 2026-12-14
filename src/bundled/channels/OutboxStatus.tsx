import { useSyncExternalStore } from "react";
import type { RelayProfiler } from "../../features/relay/profiling";
import { RelayTimings } from "./RelayTimings";
import { PRODUCT_FEEDBACK_KIND } from "../../features/relay/product-feedback";
import {
  OutboxItems,
  type OutboxActions,
} from "../../features/messages/Unsent";

export function OutboxStatus({
  profiling,
  ...actions
}: OutboxActions & { profiling: RelayProfiler }) {
  const { outbox } = actions;
  const operations = useSyncExternalStore(
    outbox.subscribe,
    outbox.snapshot,
    outbox.snapshot,
  ).filter((item) => item.event.kind !== PRODUCT_FEEDBACK_KIND);
  return (
    <details>
      <summary>Outbox · {operations.length} items</summary>
      <p>Removing an item from the outbox does not delete a sent message.</p>
      <OutboxItems
        {...actions}
        operations={operations}
        removeLabel="Remove from outbox"
      />
      <RelayTimings profiling={profiling} />
    </details>
  );
}
