import { bytesToHex } from "nostr-tools/utils";
import type { BuzzClient } from "../../buzz-mcp/client";
import type { AddedTool } from "../../buzz-mcp/session-tools";
import type { RelayEvent } from "../relay/events";
import { readErrorKind } from "../relay/errors";
import type { RelaySession } from "../relay/session";
import type { AgentKey } from "./membership";
import {
  messageRoute,
  messageText,
  messageTemplate,
  type MessageRoute,
} from "./message-delivery-intent";
import type { AgentEventTemplate } from "./native";
import type { GuardedWakeOptions, GuardedWakeOutcome } from "./runner";
import type { AgentWake } from "./types";
import { messageJournal } from "./message-delivery-storage";

export type QueueAgentMessage = Readonly<{
  operationId: string;
  channel: string;
  root?: string;
  replyTo?: string;
  text: string;
  wake?: AgentKey;
}>;

type PostStatus = "queued" | "confirmed" | "refused" | "unknown";
type WakeStatus = "pending" | "delivered" | "dropped" | "unknown";
export type AgentMessageReceipt = Readonly<{
  operationId: string;
  status: PostStatus;
  waitingForAddress?: true;
  eventId?: string;
  wakeStatus?: WakeStatus;
}>;
export type AgentMessageDelivery = Readonly<{
  supportsPendingGuard: true;
  status(caller: AgentKey, operationId: string): Promise<AgentMessageReceipt>;
  /** What admission of a message from `caller` to this exact conversation
   * would decide now. It reads only what this device has applied. */
  postingAccess(
    caller: AgentKey,
    route: Pick<QueueAgentMessage, "channel" | "root" | "replyTo">,
  ): "allowed" | "denied" | "unknown";
  wake(
    caller: AgentKey,
    operationId: string,
    recipient: AgentKey,
    wake: AgentWake,
    options: GuardedWakeOptions,
  ): Promise<Readonly<{ status: WakeStatus }>>;
}>;

type Operation = Readonly<{
  partition: string;
  plugin: string;
  caller: AgentKey;
}>;
export type MessageDeliveryRow = Readonly<{
  key: [string, string, AgentKey, string];
  partition: string;
  pending?: string;
  digest: string;
  route: MessageRoute;
  text?: string;
  signed?: RelayEvent;
  attempted?: boolean;
  retries?: number;
  retryAt?: number;
  queuedAt?: number;
  wakeClaim?: string;
  receipt: AgentMessageReceipt;
}>;

type LocalAccess = "allowed" | "denied" | "unknown";
type Address = "verified" | "invalid" | "missing";
type DeliveryHost = Readonly<{
  /** Reserves a wake until the journal settles, or returns null during restart. */
  holdWakeClaim?(): (() => void) | null;
  access(operation: Operation, route: MessageRoute): LocalAccess;
  address(operation: Operation, route: MessageRoute): Address;
  recoverAddress(
    operation: Operation,
    route: MessageRoute,
    signal: AbortSignal,
  ): Promise<Address>;
  /** Whether `sign` also posts, as for a caller whose provider holds its
   * key. Its `sign` must answer the same event again for the same `id`. */
  postsWhenSigning?(operation: Operation): boolean;
  /** A signer that also posts must stop when `allowed` turns false. */
  sign(
    operation: Operation,
    template: AgentEventTemplate,
    id: string,
    allowed: () => boolean,
  ): Promise<RelayEvent>;
  confirmed(operation: Operation, event: RelayEvent): Promise<boolean>;
  post(
    operation: Operation,
    event: RelayEvent,
    canDispatch: () => boolean,
  ): Promise<Exclude<PostStatus, "queued"> | "retry">;
}>;

export async function readAgentMessageReceipt(
  session: Pick<RelaySession, "readRemote">,
  event: RelayEvent,
  signal?: AbortSignal,
) {
  const channel = event.tags.find(([name]) => name === "h")?.[1];
  if (!channel) throw new Error("Queued message has no channel");
  const found = await session.readRemote(
    [
      {
        kinds: [9],
        authors: [event.pubkey],
        ids: [event.id],
        "#h": [channel],
        limit: 1,
        consistency: "strong",
      },
    ],
    { priority: "background", ...(signal && { signal }) },
  );
  return found.some(({ id }) => id === event.id);
}

// The relay checks its write window before it deduplicates exact event IDs.
const WRITE_WINDOW_MS = 15 * 60_000;
const expired = (event: RelayEvent) =>
  event.created_at * 1_000 < Date.now() - WRITE_WINDOW_MS;

const pending = (
  row: MessageDeliveryRow,
  current?: MessageDeliveryRow,
): current is MessageDeliveryRow =>
  current?.pending === row.partition && current.digest === row.digest;

const operationKey = (
  operation: Operation,
  id: string,
): MessageDeliveryRow["key"] => {
  if (typeof id !== "string" || !/^[!-~]{1,128}$/.test(id))
    throw new Error("Invalid message operation ID");
  return [operation.partition, operation.plugin, operation.caller, id];
};
type WakeDelivery = Readonly<{
  recipient: AgentKey;
  wake: AgentWake;
  run(route: MessageRoute): Promise<GuardedWakeOutcome>;
  check(): void;
}>;

function sameWake(route: MessageRoute, { recipient, wake }: WakeDelivery) {
  const thread = route.replyTo ?? route.root;
  return (
    route.wake === recipient &&
    wake.channel === route.channel &&
    wake.root === thread &&
    wake.topLevel === (thread ? undefined : true)
  );
}

function checkWake(
  row: MessageDeliveryRow | undefined,
  delivery: WakeDelivery,
) {
  delivery.check();
  if (row && !sameWake(row.route, delivery))
    throw new Error("Wake does not match the queued message");
}

const canClaimWake = ({ status, wakeStatus }: AgentMessageReceipt) =>
  status === "confirmed" && wakeStatus === "pending";

export class AgentMessageOutbox {
  private readonly draining = new Set<string>();

  constructor(private readonly host: DeliveryHost) {}

  private finish(
    row: MessageDeliveryRow,
    status: PostStatus,
    eventId?: string,
  ) {
    return messageJournal().change(row.key, (current) => {
      if (!pending(row, current)) return current;
      const wakeStatus =
        status !== "confirmed" && row.route.wake
          ? "dropped"
          : row.receipt.wakeStatus;
      return {
        key: row.key,
        partition: row.partition,
        digest: row.digest,
        route: row.route,
        receipt: {
          operationId: row.receipt.operationId,
          status,
          ...(eventId ? { eventId } : {}),
          ...(wakeStatus ? { wakeStatus } : {}),
        },
      };
    });
  }

  private async prepare(
    operation: Operation,
    row: MessageDeliveryRow,
    access: () => LocalAccess,
  ) {
    if (row.signed) return row.signed;
    const signed = await this.host.sign(
      operation,
      messageTemplate(row),
      row.receipt.operationId,
      () => access() === "allowed",
    );
    const saved = await messageJournal().change(row.key, (current) => {
      if (!pending(row, current)) return current;
      const { text: _, ...rest } = current;
      return { ...rest, signed };
    });
    return saved?.signed?.id === signed.id ? signed : undefined;
  }

  private defer(row: MessageDeliveryRow, uncertain?: boolean) {
    return messageJournal().change(row.key, (current) => {
      if (!pending(row, current)) return current;
      const retries = Math.min((current.retries ?? 0) + 1, 7);
      const delay = Math.min(5_000 * 2 ** (retries - 1), 300_000);
      return {
        ...current,
        retries,
        retryAt: Date.now() + delay,
        attempted: uncertain ?? current.attempted ?? false,
      };
    });
  }

  private pauseDelivery(
    access: LocalAccess,
    row: MessageDeliveryRow,
    eventId = row.signed?.id,
  ) {
    switch (access) {
      case "denied":
        return this.refuse(row, eventId);
      case "unknown":
        return this.defer(row);
      case "allowed":
        return undefined;
    }
  }

  private refuse(row: MessageDeliveryRow, eventId?: string) {
    // A new denial cannot settle an earlier attempt without a receipt.
    return this.finish(row, row.attempted ? "unknown" : "refused", eventId);
  }

  private async resolveAddress(
    operation: Operation,
    row: MessageDeliveryRow,
    signal: AbortSignal,
    access: () => LocalAccess,
  ) {
    const journal = messageJournal();
    if (!(await journal.hasAddress(row.partition, row.route))) {
      const paused = this.pauseDelivery(access(), row);
      if (paused) return paused;
      const address = await this.host
        .recoverAddress(operation, row.route, signal)
        .catch((error: unknown) => {
          if (readErrorKind(error) === "denied") return "invalid";
          throw error;
        });
      signal.throwIfAborted();
      if (address !== "verified") return this.refuse(row);
    }
    return journal.change(row.key, (current) => {
      if (!pending(row, current)) return current;
      const { waitingForAddress: _, ...receipt } = current.receipt;
      return { ...current, receipt };
    });
  }

  private async deliver(queued: MessageDeliveryRow, signal: AbortSignal) {
    const [partition, plugin, caller] = queued.key;
    const operation = { partition, plugin, caller };
    const access = (): LocalAccess =>
      signal.aborted ? "unknown" : this.host.access(operation, queued.route);
    const paused = this.pauseDelivery(access(), queued);
    if (paused) return paused;
    if (queued.receipt.waitingForAddress)
      return this.resolveAddress(operation, queued, signal, access);
    // A post made while signing has no receipt until a read confirms it.
    const row =
      queued.signed || !this.host.postsWhenSigning?.(operation)
        ? queued
        : await messageJournal().change(queued.key, (current) =>
            pending(queued, current)
              ? { ...current, attempted: true }
              : current,
          );
    if (!pending(queued, row)) return;
    // Avoid recording an attempt if access already ended during the write.
    const beforeSign = row === queued ? "allowed" : access();
    // Nothing was posted yet, so a first attempt stays unattempted.
    if (beforeSign === "unknown" && !queued.attempted)
      return this.defer(queued, false);
    const pausedBeforeSign = this.pauseDelivery(
      beforeSign,
      queued.attempted ? row : queued,
    );
    if (pausedBeforeSign) return pausedBeforeSign;
    // A signer that also posts may fail for good. Without an event, only the
    // row's age can settle it, and the signer may still have posted.
    const stale =
      row.attempted &&
      !row.signed &&
      (row.queuedAt ?? Number.POSITIVE_INFINITY) < Date.now() - WRITE_WINDOW_MS;
    const signed = await this.prepare(operation, row, access).catch(
      (error: unknown) => {
        if (!stale || signal.aborted) throw error;
        return null;
      },
    );
    if (signed === null) return this.finish(row, "unknown");
    if (!signed) return;
    signal.throwIfAborted();
    const reconciled =
      row.attempted && (await this.host.confirmed(operation, signed));
    if (reconciled) return this.finish(row, "confirmed", signed.id);
    if (expired(signed)) return this.refuse(row, signed.id);
    return this.publish(operation, row, signed, access);
  }

  private async publish(
    operation: Operation,
    row: MessageDeliveryRow,
    signed: RelayEvent,
    access: () => LocalAccess,
  ) {
    // A restart after this write must reconcile even if the reply never arrived.
    const saved = await messageJournal().change(row.key, (current) =>
      pending(row, current)
        ? {
            ...current,
            attempted: true,
            receipt: { ...current.receipt, eventId: signed.id },
          }
        : current,
    );
    if (!pending(row, saved)) return;
    const guard = { denied: false };
    const status = await this.host
      .post(operation, signed, () => {
        const current = access();
        guard.denied = current === "denied";
        return current === "allowed";
      })
      .catch(() => "unknown" as const);
    if (guard.denied || status === "refused")
      return this.refuse(row, signed.id);
    if (status === "confirmed") return this.finish(row, status, signed.id);
    return this.defer(row, status === "unknown" || !!row.attempted);
  }

  async queue(
    operation: Operation,
    input: QueueAgentMessage,
    check: () => void,
  ) {
    const key = operationKey(operation, input.operationId);
    const route = messageRoute(input);
    const text = messageText(input);
    const intent = new TextEncoder().encode(JSON.stringify([key, route, text]));
    const digest = bytesToHex(
      new Uint8Array(await crypto.subtle.digest("SHA-256", intent)),
    );
    const journal = messageJournal();
    const verified =
      route.root && (await journal.hasAddress(operation.partition, route));
    const row = await journal.change(key, (existing) => {
      check();
      if (existing) return existing;
      if (this.host.access(operation, route) !== "allowed")
        throw new Error(
          "Posting access to this exact conversation is unavailable",
        );
      const address =
        verified || !route.root
          ? "verified"
          : this.host.address(operation, route);
      if (address === "invalid")
        throw new Error(
          "Posting access to this exact conversation is unavailable",
        );
      return {
        key,
        partition: operation.partition,
        pending: operation.partition,
        retryAt: Date.now(),
        queuedAt: Date.now(),
        route,
        text,
        digest,
        receipt: {
          operationId: key[3],
          status: "queued",
          ...(address === "missing" ? { waitingForAddress: true } : {}),
          ...(route.wake ? { wakeStatus: "pending" } : {}),
        },
      };
    });
    if (row?.digest !== digest)
      throw new Error("Message operation ID already has a different intent");
    return row.receipt;
  }

  async status(operation: Operation, id: string) {
    return (
      (await messageJournal().get(operationKey(operation, id)))?.receipt ?? {
        operationId: id,
        status: "unknown" as const,
      }
    );
  }

  private async claimWake(
    key: MessageDeliveryRow["key"],
    delivery: WakeDelivery,
  ) {
    const claim = crypto.randomUUID();
    const row = await messageJournal().change(key, (existing) => {
      checkWake(existing, delivery);
      if (!existing || !canClaimWake(existing.receipt)) return existing;
      // A crash after this write may hide the only wake's outcome.
      return {
        ...existing,
        wakeClaim: claim,
        receipt: { ...existing.receipt, wakeStatus: "unknown" },
      };
    });
    return { row, claim };
  }

  async wake(
    operation: Operation,
    id: string,
    delivery: WakeDelivery,
  ): Promise<Readonly<{ status: WakeStatus }>> {
    const key = operationKey(operation, id);
    const release = this.host.holdWakeClaim?.();
    if (release === null) {
      const row = await messageJournal().get(key);
      checkWake(row, delivery);
      return { status: row?.receipt.wakeStatus ?? "unknown" };
    }
    try {
      const { row, claim } = await this.claimWake(key, delivery);
      if (row?.wakeClaim !== claim)
        return { status: row?.receipt.wakeStatus ?? "unknown" };
      const outcome = await delivery
        .run(row.route)
        .catch(() => ({ status: "unknown" as const }));
      if (outcome.status === "unknown") return outcome;
      await messageJournal().change(key, (current) => {
        if (current?.wakeClaim !== claim) return current;
        const { wakeClaim, ...completed } = current;
        return {
          ...completed,
          receipt: { ...current.receipt, wakeStatus: outcome.status },
        };
      });
      return outcome;
    } finally {
      release?.();
    }
  }

  async drain(partition: string, signal: AbortSignal) {
    if (this.draining.has(partition)) return;
    this.draining.add(partition);
    try {
      await navigator.locks.request(
        `buzz-agent-messages:${partition}`,
        { ifAvailable: true },
        async (lock) => {
          if (!lock) return;
          const rows = await messageJournal().due(partition, Date.now());
          for (const row of rows) {
            if (signal.aborted) break;
            await this.deliver(row, signal).catch(async (error: unknown) => {
              if (signal.aborted) return;
              console.warn(
                "Agent message delivery deferred",
                row.receipt.operationId,
                error,
              );
              await this.defer(row);
            });
          }
        },
      );
    } finally {
      this.draining.delete(partition);
    }
  }
}

type Queue = (
  client: BuzzClient,
  channel: string | undefined,
  input: QueueAgentMessage,
  check: () => void,
) => Promise<AgentMessageReceipt>;
export const messageQueues = new WeakMap<AddedTool, Queue>();
