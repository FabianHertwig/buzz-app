import type { ChannelMessage } from "./contracts";
import type { EventData } from "./events";
import { newer } from "./events";
import { collapseHuddleCards, foldMessages, messageAuthor } from "./fold";
import type { OutgoingEvent } from "./outbox";
import type { RelayProfiler } from "./profiling";

import { channelRowKind as messageKind } from "./membership";
import { compareMessages, eventMs, MessageClock } from "./message-order";
import { reactionTarget } from "./reaction-target";
import { relayedFromClaim } from "./relayed-from";
import { sameMessageRow } from "./row-identity";
import { threadReference } from "./thread-reference";
import { freezeArray } from "../../shared/freeze-array.ts";

const PARENT_OVERLAY_DEPTH = 2;
const CHILD_OVERLAY_DEPTH = 1;
const INCREMENTAL_ROW_UPDATE_LIMIT = 32;

export type RowDelta = Readonly<{
  before?: ChannelMessage | undefined;
  after?: ChannelMessage | undefined;
}>;

export type ProjectionDeltaResult = Readonly<{
  rows: readonly ChannelMessage[];
  changed: ReadonlyMap<string, RowDelta>;
}>;

function lowerBound(
  rows: readonly ChannelMessage[],
  target: ChannelMessage,
): number {
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (compareMessages(rows[middle] as ChannelMessage, target) < 0)
      low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Update a `compareMessages`-sorted row list from a small set of row deltas. */
export function applySortedRowDeltas(
  previous: readonly ChannelMessage[],
  changed: ReadonlyMap<string, RowDelta>,
  excludeId?: string,
): readonly ChannelMessage[] | undefined {
  let relevant = 0;
  for (const [id, delta] of changed) {
    if (id === excludeId) continue;
    if (delta.before !== delta.after) relevant++;
  }
  if (relevant === 0) return previous;
  if (relevant > INCREMENTAL_ROW_UPDATE_LIMIT) return undefined;
  const next = previous.slice();
  for (const [id, { before, after }] of changed) {
    if (id === excludeId || before === after) continue;
    if (before && after && compareMessages(before, after) === 0) {
      const index = lowerBound(next, before);
      if (index < next.length && next[index]?.id === id) {
        next[index] = after;
        continue;
      }
      return undefined;
    }
    if (before) {
      const index = lowerBound(next, before);
      if (index < next.length && next[index]?.id === id) next.splice(index, 1);
      else return undefined;
    }
    if (after) {
      const last = next[next.length - 1];
      if (!last || compareMessages(last, after) < 0) next.push(after);
      else next.splice(lowerBound(next, after), 0, after);
    }
  }
  return freezeArray(next);
}

/** Per-window indexes. New evidence folds only affected messages; status updates never fold. */
export class MessageProjection {
  private inputs = new Map<string, EventData>();
  private remoteInputs = new Map<string, EventData>();
  private localInputs = new Map<string, EventData>();
  private overlays = new Map<string, Set<string>>();
  private messages = new Map<string, ChannelMessage>();
  private deliveries = new Map<string, OutgoingEvent>();
  private owners = new Map<
    string,
    { author: string | undefined; relayed: string | undefined }
  >();
  private ownerValues = new Map<string, string | undefined>();
  private ownerRows = new Map<string, Set<string>>();
  private rowOwnerKeys = new Map<string, Set<string>>();
  private huddleCount = 0;
  /** This client's reply sends that no relay summary has counted yet. A send
   * `sending` or `failed` when first retained is known to be uncounted: the
   * relay never committed a rejected send, which its row keeps visible for
   * retry across a restart, whereas a confirmed or unknown journal-restored
   * reply is already in its root's retained summary, and another user's live
   * reply is counted by the relay's follow-up.
   * The relay emits a thread's summary after each reply commits, racing the
   * publish receipt and the echo, so a newer root summary observed since the
   * send began vouches for it and the reply leaves once its send also has no
   * attempt in flight (accepted, echoed or unanswered), whichever lands second.
   * Clocks never decide this: the reply carries the client's, the summary the
   * relay's. */
  private pending = new Set<string>();
  private vouched = new Set<string>();
  private rows: readonly ChannelMessage[] = freezeArray([]);
  constructor(
    private channelId: string,
    private relayAuthor: string,
    private profiling: Pick<RelayProfiler, "measure">,
    private clock = new MessageClock(),
    private signingAuthority?: string,
    private agentOwner?: (pubkey: string) => string | undefined,
    private includeReplies = false,
  ) {}
  snapshot() {
    return this.rows;
  }
  hasInput(id: string) {
    return this.inputs.has(id);
  }
  hasRow(id: string) {
    return this.messages.has(id);
  }
  row(id: string) {
    return this.messages.get(id);
  }
  hasDeletionTargeting(id: string) {
    const refs = this.overlays.get(id);
    if (!refs) return false;
    for (const ref of refs) {
      const event = this.inputs.get(ref);
      if (event && (event.kind === 5 || event.kind === 9005)) return true;
    }
    return false;
  }
  ownersChanged() {
    for (const [pubkey, owner] of this.ownerValues)
      if (this.agentOwner?.(pubkey) !== owner) return true;
    return false;
  }
  clear() {
    this.inputs.clear();
    this.remoteInputs.clear();
    this.localInputs.clear();
    this.overlays.clear();
    this.messages.clear();
    this.deliveries.clear();
    this.owners.clear();
    this.ownerValues.clear();
    this.ownerRows.clear();
    this.rowOwnerKeys.clear();
    this.huddleCount = 0;
    this.pending.clear();
    this.vouched.clear();
    this.rows = freezeArray([]);
  }
  /** Check whether a remote event folds into a row using only remote evidence. */
  foldRemoteRow(id: string): boolean {
    const event = this.remoteInputs.get(id);
    if (!event || !messageKind(event.kind)) return false;
    const overlayIds = this.overlayIds(id);
    const batch: EventData[] = [event];
    for (const ref of overlayIds) {
      const overlay = this.remoteInputs.get(ref);
      if (overlay) batch.push(overlay);
    }
    return foldMessages(this.channelId, this.relayAuthor, batch, {
      includeReplies: this.includeReplies,
      collapseHuddles: false,
      signingAuthority: this.signingAuthority,
      agentOwner: this.agentOwner,
    }).some((row) => row.id === id);
  }
  private targets(event: EventData): string[] {
    if (messageKind(event.kind)) {
      if (this.includeReplies) return [event.id];
      const rootId = threadReference(event)?.rootId;
      return rootId ? [event.id, rootId] : [event.id];
    }
    if (event.kind === 7) {
      const target = reactionTarget(event);
      return target ? [target] : [];
    }
    if (event.kind === 39005) {
      if (event.pubkey !== this.relayAuthor) return [];
      const target = event.tags.find(([name]) => name === "e")?.[1];
      return target ? [target] : [];
    }
    return event.tags.flatMap(([name, value]) =>
      name === "e" && value ? [value] : [],
    );
  }
  private parents(event: EventData): string[] {
    return this.targets(event).filter((target) => target !== event.id);
  }
  private recordRowOwners(id: string, looked: ReadonlySet<string>) {
    const previous = this.rowOwnerKeys.get(id);
    if (previous) {
      for (const pubkey of previous) {
        if (looked.has(pubkey)) continue;
        const rows = this.ownerRows.get(pubkey);
        rows?.delete(id);
        if (!rows?.size) {
          this.ownerRows.delete(pubkey);
          this.ownerValues.delete(pubkey);
        }
      }
    }
    if (!looked.size) {
      this.rowOwnerKeys.delete(id);
      return;
    }
    const nextKeys = new Set(looked);
    this.rowOwnerKeys.set(id, nextKeys);
    for (const pubkey of nextKeys) {
      let rows = this.ownerRows.get(pubkey);
      if (!rows) {
        rows = new Set();
        this.ownerRows.set(pubkey, rows);
      }
      rows.add(id);
    }
  }
  private clearRowOwners(id: string) {
    const previous = this.rowOwnerKeys.get(id);
    if (!previous) return;
    this.rowOwnerKeys.delete(id);
    for (const pubkey of previous) {
      const rows = this.ownerRows.get(pubkey);
      rows?.delete(id);
      if (!rows?.size) {
        this.ownerRows.delete(pubkey);
        this.ownerValues.delete(pubkey);
      }
    }
  }
  private setMessage(
    id: string,
    row: ChannelMessage | undefined,
    changed: Map<string, RowDelta>,
  ) {
    const existing = this.messages.get(id);
    if (row) {
      if (existing && sameMessageRow(existing, row)) return;
      if (existing?.huddle) this.huddleCount--;
      if (row.huddle) this.huddleCount++;
      this.messages.set(id, row);
      changed.set(id, { before: existing, after: row });
    } else if (existing) {
      if (existing.huddle) this.huddleCount--;
      this.messages.delete(id);
      this.clearRowOwners(id);
      changed.set(id, { before: existing, after: undefined });
    }
  }
  /** Apply an incremental remote delta and current local operations in O(delta). */
  applyDelta({
    added = [],
    removed = [],
    operations = [],
    recheckOwners = false,
  }: {
    added?: readonly EventData[] | undefined;
    removed?: readonly string[] | undefined;
    operations?: readonly OutgoingEvent[] | undefined;
    recheckOwners?: boolean | undefined;
  }): ProjectionDeltaResult {
    const addedEffective: EventData[] = [];
    const removedEffective = new Map<string, EventData>();
    const markRemoved = (id: string, event: EventData) => {
      if (!removedEffective.has(id)) removedEffective.set(id, event);
    };
    for (const id of removed) {
      const previous = this.remoteInputs.get(id);
      if (!previous) continue;
      this.remoteInputs.delete(id);
      if (!this.localInputs.has(id)) {
        this.inputs.delete(id);
        markRemoved(id, previous);
      }
    }
    for (const event of added) {
      const previous = this.remoteInputs.get(event.id);
      this.remoteInputs.set(event.id, event);
      if (this.localInputs.has(event.id)) continue;
      if (!previous) {
        this.inputs.set(event.id, event);
        addedEffective.push(event);
      } else if (previous !== event) {
        markRemoved(event.id, previous);
        this.inputs.set(event.id, event);
        addedEffective.push(event);
      }
    }
    const deliveries = new Map(operations.map((item) => [item.event.id, item]));
    for (const [id, previous] of this.localInputs) {
      if (deliveries.has(id)) continue;
      this.localInputs.delete(id);
      const fallback = this.remoteInputs.get(id);
      if (fallback) {
        if (fallback !== previous) {
          markRemoved(id, previous);
          this.inputs.set(id, fallback);
          addedEffective.push(fallback);
        }
      } else {
        this.inputs.delete(id);
        markRemoved(id, previous);
      }
    }
    for (const [id, item] of deliveries) {
      const previous = this.inputs.get(id);
      this.localInputs.set(id, item.event);
      if (!previous) {
        this.inputs.set(id, item.event);
        addedEffective.push(item.event);
      } else if (previous !== item.event) {
        markRemoved(id, previous);
        this.inputs.set(id, item.event);
        addedEffective.push(item.event);
      }
    }
    const affected = new Set<string>();
    for (const [id, event] of removedEffective) {
      for (const target of this.targets(event)) {
        affected.add(target);
        if (target !== id) {
          const refs = this.overlays.get(target);
          refs?.delete(id);
          if (!refs?.size) this.overlays.delete(target);
        }
      }
    }
    for (const event of addedEffective) {
      const { id } = event;
      for (const target of this.targets(event)) {
        affected.add(target);
        if (target !== id) {
          let refs = this.overlays.get(target);
          if (!refs) {
            refs = new Set();
            this.overlays.set(target, refs);
          }
          refs.add(id);
        }
      }
    }
    if (recheckOwners) {
      for (const [pubkey, owner] of this.ownerValues) {
        const current = this.agentOwner?.(pubkey);
        if (current === owner) continue;
        this.ownerValues.set(pubkey, current);
        for (const rowId of this.ownerRows.get(pubkey) ?? [])
          affected.add(rowId);
      }
    }
    if (affected.size) {
      const parentQueue = [...affected].map((id) => ({ id, depth: 0 }));
      const queuedParents = new Set(affected);
      for (let index = 0; index < parentQueue.length; index++) {
        const { id, depth } = parentQueue[index] ?? {};
        if (!id || depth === undefined || depth >= PARENT_OVERLAY_DEPTH)
          continue;
        const event = this.inputs.get(id) ?? removedEffective.get(id);
        if (!event) continue;
        for (const parent of this.parents(event)) {
          affected.add(parent);
          if (!queuedParents.has(parent)) {
            queuedParents.add(parent);
            parentQueue.push({ id: parent, depth: depth + 1 });
          }
        }
      }
    }
    const changed = new Map<string, RowDelta>();
    for (const [id, item] of deliveries) {
      const previous = this.deliveries.get(id);
      if (
        previous?.delivery !== item.delivery ||
        previous?.error !== item.error
      ) {
        if (messageKind(item.event.kind) && !affected.has(id)) {
          const row = this.messages.get(id);
          if (row) this.setMessage(id, this.withDelivery(row, item), changed);
        }
      }
    }
    for (const id of this.deliveries.keys()) {
      if (!deliveries.has(id) && !affected.has(id)) {
        const row = this.messages.get(id);
        if (row)
          this.setMessage(id, this.withDelivery(row, undefined), changed);
      }
    }
    this.deliveries = deliveries;
    if (affected.size) {
      this.profiling.measure(
        "view.fold",
        this.channelId,
        () => {
          for (const id of affected) {
            const event = this.inputs.get(id);
            if (!event || !messageKind(event.kind)) {
              this.setMessage(id, undefined, changed);
              continue;
            }
            const overlayIds = this.overlayIds(id);
            const batch: EventData[] = [event];
            for (const ref of overlayIds) {
              const overlay = this.inputs.get(ref);
              if (overlay) batch.push(overlay);
            }
            const looked = new Set<string>();
            const trackedOwner = this.agentOwner
              ? (pubkey: string) => {
                  const owner = this.agentOwner?.(pubkey);
                  looked.add(pubkey);
                  this.ownerValues.set(pubkey, owner);
                  return owner;
                }
              : undefined;
            const row = foldMessages(this.channelId, this.relayAuthor, batch, {
              includeReplies: this.includeReplies,
              collapseHuddles: false,
              signingAuthority: this.signingAuthority,
              agentOwner: trackedOwner,
              pendingReplies: this.includeReplies ? undefined : this.pending,
            }).find((candidate) => candidate.id === id);
            if (row) {
              this.recordRowOwners(id, looked);
              this.setMessage(
                id,
                this.withDelivery(row, deliveries.get(id)),
                changed,
              );
            } else {
              this.setMessage(id, undefined, changed);
            }
          }
        },
        affected.size,
      );
    }
    if (changed.size) {
      const updated =
        this.huddleCount === 0 && this.rows.length > 0
          ? applySortedRowDeltas(this.rows, changed)
          : undefined;
      this.rows =
        updated ??
        freezeArray(
          (this.huddleCount > 0
            ? collapseHuddleCards([...this.messages.values()], this.relayAuthor)
            : [...this.messages.values()]
          ).sort(compareMessages),
        );
    }
    return { rows: this.rows, changed };
  }
  reconcile(
    events: readonly EventData[],
    operations: readonly OutgoingEvent[],
  ) {
    const next = new Map<string, EventData>();
    const fresh: EventData[] = [];
    let messages = 0;
    for (const event of events) {
      const first = !next.has(event.id);
      next.set(event.id, event);
      if (!first) continue;
      if (messageKind(event.kind)) messages++;
      if (!this.inputs.has(event.id)) fresh.push(event);
    }
    const deliveries = new Map(operations.map((item) => [item.event.id, item]));
    const affected = new Set<string>();
    for (const event of events) {
      if (!messageKind(event.kind)) continue;
      // A relayed row is the agent's only while the author owns that agent.
      const relayed = relayedFromClaim(event)?.agent;
      const author = this.agentOwner?.(
        messageAuthor(event, this.signingAuthority),
      );
      const relayedOwner = relayed ? this.agentOwner?.(relayed) : undefined;
      const owner = this.owners.get(event.id);
      if (!owner || owner.author !== author || owner.relayed !== relayedOwner) {
        affected.add(event.id);
        this.owners.set(event.id, { author, relayed: relayedOwner });
      }
    }
    if (this.owners.size > messages)
      for (const id of this.owners.keys())
        if (!next.has(id)) this.owners.delete(id);
    const summarized = new Set<string>();
    if (this.inputs.size + fresh.length > next.size)
      for (const [id, event] of this.inputs) {
        if (next.has(id)) continue;
        this.pending.delete(id);
        this.vouched.delete(id);
        for (const target of this.targets(event)) {
          affected.add(target);
          const refs = this.overlays.get(target);
          refs?.delete(id);
          if (!refs?.size) this.overlays.delete(target);
        }
      }
    for (const event of fresh) {
      const { id } = event;
      // Stable event IDs identify immutable payloads, including unsigned local intent.
      if (messageKind(event.kind)) {
        this.clock.observe(this.channelId, eventMs(event));
        const delivery = deliveries.get(id)?.delivery;
        if (
          !this.includeReplies &&
          threadReference(event)?.rootId &&
          (delivery === "sending" || delivery === "failed")
        )
          this.pending.add(id);
      } else if (event.kind === 39005 && event.pubkey === this.relayAuthor) {
        const root = event.tags.find(([name]) => name === "e")?.[1];
        if (root) summarized.add(root);
      }
      for (const target of this.targets(event)) {
        affected.add(target);
        if (target !== id) {
          const refs = this.overlays.get(target) ?? new Set<string>();
          refs.add(id);
          this.overlays.set(target, refs);
        }
      }
    }
    for (const root of summarized) {
      const refs = [...(this.overlays.get(root) ?? [])].flatMap(
        (ref) => next.get(ref) ?? [],
      );
      // Only a summary that becomes the root's newest can vouch for its replies;
      // a stale page overlay landing after a live one must not.
      const latest = refs
        .filter((ref) => ref.kind === 39005 && ref.pubkey === this.relayAuthor)
        .reduce<EventData | undefined>(
          (current, ref) => newer(current, ref),
          undefined,
        );
      if (!latest || this.inputs.has(latest.id)) continue;
      for (const ref of refs)
        if (this.pending.has(ref.id)) this.vouched.add(ref.id);
    }
    for (const id of this.pending) {
      const delivery = deliveries.get(id)?.delivery;
      // A failed attempt never committed, so no summary so far has counted it.
      if (delivery === "failed") this.vouched.delete(id);
      if (!this.vouched.has(id) || delivery === "sending") continue;
      this.pending.delete(id);
      this.vouched.delete(id);
      affected.add(id);
    }
    // A deletion of an edit/reaction changes its owning message, not a row
    // whose ID is the overlay. Include removed inputs for failure rollback.
    const parentQueue = [...affected].map((id) => ({ id, depth: 0 }));
    const queuedParents = new Set(affected);
    for (let index = 0; index < parentQueue.length; index++) {
      const { id, depth } = parentQueue[index] ?? {};
      if (!id || depth === undefined || depth >= PARENT_OVERLAY_DEPTH) continue;
      const event = next.get(id) ?? this.inputs.get(id);
      if (!event) continue;
      for (const parent of this.parents(event)) {
        affected.add(parent);
        if (!queuedParents.has(parent)) {
          queuedParents.add(parent);
          parentQueue.push({ id: parent, depth: depth + 1 });
        }
      }
    }
    this.inputs = next;
    for (const [id, item] of deliveries) {
      const previous = this.deliveries.get(id);
      if (
        previous?.delivery !== item.delivery ||
        previous?.error !== item.error
      ) {
        if (messageKind(item.event.kind) && !affected.has(id))
          this.delivery(id, item);
      }
    }
    for (const id of this.deliveries.keys())
      if (!deliveries.has(id) && !affected.has(id))
        this.delivery(id, undefined);
    this.deliveries = deliveries;
    if (affected.size)
      this.profiling.measure(
        "view.fold",
        this.channelId,
        () => {
          for (const id of affected) {
            const event = next.get(id);
            const overlayIds = this.overlayIds(id);
            const row =
              event && messageKind(event.kind)
                ? foldMessages(
                    this.channelId,
                    this.relayAuthor,
                    [
                      event,
                      ...[...overlayIds].flatMap((ref) => next.get(ref) ?? []),
                    ],
                    {
                      includeReplies: this.includeReplies,
                      collapseHuddles: false,
                      signingAuthority: this.signingAuthority,
                      agentOwner: this.agentOwner,
                      pendingReplies: this.includeReplies
                        ? undefined
                        : this.pending,
                    },
                  ).find((row) => row.id === id)
                : undefined;
            if (row)
              this.messages.set(id, this.withDelivery(row, deliveries.get(id)));
            else this.messages.delete(id);
          }
          this.rows = freezeArray(
            collapseHuddleCards(
              [...this.messages.values()],
              this.relayAuthor,
            ).sort(compareMessages),
          );
        },
        affected.size,
      );
    return this.rows;
  }
  private overlayIds(id: string) {
    const overlayIds = new Set(this.overlays.get(id) ?? []);
    let frontier = [...overlayIds];
    for (let depth = 0; depth < CHILD_OVERLAY_DEPTH; depth++) {
      const children: string[] = [];
      for (const ref of frontier) {
        for (const child of this.overlays.get(ref) ?? []) {
          if (overlayIds.has(child)) continue;
          overlayIds.add(child);
          children.push(child);
        }
      }
      frontier = children;
      if (!frontier.length) break;
    }
    return overlayIds;
  }
  private withDelivery(
    row: ChannelMessage,
    item: OutgoingEvent | undefined,
  ): ChannelMessage {
    if (!item) {
      if (
        row.delivery === undefined &&
        row.deliveryError === undefined &&
        row.deliveryNoticeOnError === undefined
      )
        return row;
      const {
        delivery: _delivery,
        deliveryError: _deliveryError,
        deliveryNoticeOnError: _deliveryNoticeOnError,
        ...rest
      } = row;
      return Object.freeze(rest);
    }
    return Object.freeze({
      ...row,
      delivery: item.delivery,
      deliveryError: item.error,
      deliveryNoticeOnError: item.held && item.waits,
    });
  }
  private delivery(id: string, item: OutgoingEvent | undefined) {
    const row = this.messages.get(id);
    if (!row) return;
    const next = this.withDelivery(row, item);
    this.messages.set(id, next);
    this.rows = freezeArray(
      this.rows.map((old) => (old.id === id ? next : old)),
    );
  }
}
