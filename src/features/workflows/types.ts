import type { Delivery } from "../relay/outbox";

/** Canonical signed coordinate, bound to the owning community session. */
export type WorkflowReference = Readonly<{
  id: string;
  owner: string;
  channelId: string;
}>;

/** Configuration intent, not proof of runtime presence, enabled state or authority. */
export type WorkflowDefinition = WorkflowReference &
  Readonly<{
    revision: string;
    createdAt: number;
    yaml: string;
  }>;

export type WorkflowDefinitions = Readonly<{
  items: readonly WorkflowDefinition[];
  /** A bounded configuration snapshot is not a complete runtime inventory. */
  partial: boolean;
  /** Channels whose definition read stopped at the result limit. */
  partialChannelIds?: readonly string[];
}>;

/** Views belong to a captured session; dispose only releases this read interest. */
export interface WorkflowView<T> {
  snapshot(): Readonly<{
    status: "idle" | "loading" | "ready" | "error" | "unavailable";
    data: T;
    error?: string;
    /** With `error`, a read that can recover without the user: the stream
     * dropped or the read was cancelled (`interrupted`), relay admission asked
     * for a delay (`paused`), or a channel stopped being readable (`access`). */
    cause?: "interrupted" | "paused" | "access";
    /** With `paused`: the earliest the same read can be admitted. */
    retryAfterMs?: number;
    /** With "error": the relay itself refused this read (401 or 403), so
     * whatever was copied from earlier reads must go. Absent for a failure
     * that may pass on its own. */
    denied?: true;
    /** With "error": the relay answered 404 for this workflow's runs. It
     * answers that both for a workflow that does not exist and for one this
     * person may not read, so the copies go as for `denied` and no reason is
     * known. */
    notFound?: true;
  }>;
  subscribe(listener: () => void): () => void;
  refresh(options?: { ifStale?: boolean }): Promise<void>;
  dispose(): void;
}

/** Preserve the relay cursor pair verbatim, including fractional timestamp precision. */
export type WorkflowRunCursor = Readonly<{ before: string; beforeId: string }>;
export type WorkflowRun = Readonly<{
  id: string;
  workflowId: string;
  status:
    | "pending"
    | "running"
    | "waiting_approval"
    | "completed"
    | "failed"
    | "cancelled";
  /** 0-based index of the step the run is on; equals the step count once completed. The relay writes it only at start, on approval suspend, on failure, and on completion, so it is stale while running. */
  currentStep: number;
  trace: readonly unknown[];
  /** Set when the relay marks the run running, before its first step. Null on a failed run means the relay rejected it before any step ran (at capacity, unreadable definition, or the start itself failed). */
  startedAt: number | null;
  completedAt: number | null;
  createdAt: number;
  errorCode: string | null;
  errorMessage: string | null;
}>;
export type WorkflowRunPage = Readonly<{
  runs: readonly WorkflowRun[];
  next: WorkflowRunCursor | null;
}>;
/** Delivery evidence and domain outcome are deliberately separate. No secret here. */
export type WorkflowOperation = Readonly<{
  eventId: string;
  workflow: WorkflowReference;
  action: "save" | "delete" | "trigger";
  /** Unix seconds from the signed command. */
  createdAt: number;
  delivery: Delivery;
  outcome: "pending" | "succeeded" | "rejected" | "unknown";
  error?: string;
  runId?: string;
  /** A one-time webhook secret awaits `takeWebhookSecret`; the value itself is never here. */
  secretHeld?: boolean;
}>;

/** Host availability, NOT per-row permission; the relay remains authoritative. */
export type WorkflowAvailability = Readonly<{
  definitions: boolean;
  history: boolean;
  save: boolean;
  trigger: boolean;
  delete: boolean;
}>;

/** Bundled UI contract. No socket, signer, arbitrary HTTP, scheduler or approval writes. */
export interface WorkflowCapability {
  readonly availability: WorkflowAvailability;
  /** Local verified ownership evidence; the relay authorizes every deletion. */
  readonly permissions: Readonly<{
    canDelete(workflow: WorkflowReference): boolean;
    subscribe(listener: () => void): () => void;
  }>;
  /** Arrays page a batch of up to 128 channels; single-channel detail reads stay bounded. */
  definitions(
    channelId: string | readonly string[],
  ): WorkflowView<WorkflowDefinitions>;
  /** The live stream is back after a drop, so interrupted reads can resume. */
  onReconnect(listener: () => void): () => void;
  runs(
    workflow: WorkflowReference,
    cursor?: WorkflowRunCursor,
  ): WorkflowView<WorkflowRunPage>;
  /** Synchronous local intent ID; follow operations for delivery and domain completion.
   * Existing definitions preserve author/channel/id and use their signed revision.
   * New definitions get a new UUID. YAML mode uses the same host restrictions.
   */
  save(
    input: Readonly<{
      channelId: string;
      yaml: string;
      existing?: WorkflowDefinition;
    }>,
  ): string;
  delete(workflow: WorkflowDefinition): string;
  trigger(workflow: WorkflowDefinition): string;
  /** One-shot: returns the secret a succeeded save received and forgets it.
   * Memory only; it is never journaled, logged or placed on an operation. */
  takeWebhookSecret(eventId: string): string | undefined;
  /** Display-only hook address; undefined when the host advertised no relay HTTP base. */
  webhookUrl(workflowId: string): string | undefined;
  operations: Readonly<{
    snapshot(): readonly WorkflowOperation[];
    subscribe(listener: () => void): () => void;
    dismiss(eventId: string): Promise<void>;
  }>;
}
