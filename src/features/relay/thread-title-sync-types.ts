import type { EventTemplate } from "nostr-tools";
import type { ChannelMessage } from "./contracts";
import type { EventData, SignatureVerifier } from "./events";

export type ThreadTitleSyncStatus =
  | "pending"
  | "confirmed"
  | "refused"
  | "unknown";

/** Local receipt describing this device's latest saved thread-title operation
 * for one message (not a global mirror of remote devices). */
export type ThreadTitleSyncRecord = Readonly<{
  operationId: string;
  revision: number;
  origin: string;
  viewer: string;
  channelId: string;
  messageId: string;
  claimed: boolean;
  durability: "saved";
  status: ThreadTitleSyncStatus;
  editId?: string;
  error?: string;
  updatedAt: number;
}>;

/** Local operation receipt returned by `threadTitleSync.set` and `get`. */
export type ThreadTitleSyncReceipt = ThreadTitleSyncRecord;

export type ThreadTitleSyncEpochRead =
  | Readonly<{ status: "present"; epoch: string }>
  | Readonly<{ status: "absent"; purged: boolean }>
  | Readonly<{ status: "unreadable" }>;

export interface ThreadTitleSyncEpoch {
  /** Inspect the current partition lifecycle marker, distinguishing a present
   * marker, a confirmed-absent marker (fresh or deliberately removed), and
   * unreadable browser storage. */
  read(): ThreadTitleSyncEpochRead;
  /** Return the active partition lifecycle marker, persisting and verifying a
   * new one if absent. Throws when storage cannot be read or written. */
  ensure(): string;
}

export interface ThreadTitleSync {
  /** Save the author's thread-title choice locally and sync off the UI thread.
   * Present only when the session supports durable writes and off-thread sync. */
  set?(
    message: Pick<ChannelMessage, "id">,
    claimed: boolean,
  ): Promise<ThreadTitleSyncReceipt>;
  /** Reference-stable readback for `useSyncExternalStore`, restricted to
   * locally authorized records for this session's community, viewer and
   * readable channels. */
  get(channelId: string, messageId: string): ThreadTitleSyncRecord | undefined;
  /** Subscribe to local saves, background sync updates, access invalidations
   * and cross-window commits. */
  subscribe(listener: () => void): () => void;
  /** Resolves once initial local storage hydration completes. */
  ready(): Promise<void>;
}

/** Internal recovery entry for a dispatched edit whose delivery is uncertain.
 * Persisted before wire publication so reload or crash never duplicates it, and
 * retained independently even after a newer local choice supersedes the prior
 * operation. Stores only bound identifiers and the 64-byte Schnorr signature
 * (`sig`) — never message plaintext, tags, or attachment metadata — so an
 * unreceived event can be deterministically reconstructed from live relay state
 * and idempotently retransmitted under the exact same event ID only when the
 * reconstructed event hash matches `editId`. */
export type UncertainThreadTitleEdit = Readonly<{
  editId: string;
  createdAt: number;
  claimed: boolean;
  operationId: string;
  recordedAt?: number;
  lastAttemptAt?: number;
  sig?: string;
  recoveryStopped?: true;
  recoveryChecks?: number;
  recoveryStartedAt?: number;
}>;

export type ThreadTitleSyncLocalOutboxState = Readonly<{
  pending: readonly EventData[];
  seen: readonly EventData[];
}>;

export type ThreadTitleSyncLocalTitleDecision = Readonly<{
  editId: string;
  seq: number;
}>;

export type StoredThreadTitleSyncRecord = ThreadTitleSyncRecord &
  Readonly<{
    version?: number;
    choiceSavedAt?: number;
    confirmedEditCreatedAt?: number;
    partitionEpoch?: string;
    baseLiveTitleAfter?: number;
    decisionSeq?: number;
    leaseOwner?: string;
    leaseExpiresAt?: number;
    uncertainEdits?: readonly UncertainThreadTitleEdit[];
    knownOwnEditIds?: readonly string[];
    supersededByEditIds?: readonly string[];
  }>;

export type ThreadTitleSyncEditFloor = Readonly<{
  lastCreatedAt: number;
  lastTitleCreatedAt?: number;
  bodyEditRevision: number;
  decisionSeq?: number;
  titleEditIds: readonly string[];
  titleDecisions?: readonly ThreadTitleSyncLocalTitleDecision[];
  partitionEpoch?: string;
  updatedAt: number;
}>;

export type ThreadTitleSyncAllocateTimestampInput = Readonly<{
  messageId: string;
  minCreatedAt: number;
  now: number;
  source: "body" | "title" | "legacy-title";
  /** Reject instead of advancing if an ordinary body edit allocated since this revision. */
  expectedBodyEditRevision?: number | undefined;
  /** Maximum permitted `created_at` (clock-skew guard checked before mutating state). */
  maxCreatedAt?: number | undefined;
  partitionEpoch?: string | undefined;
  resolvePartitionEpoch?: (() => string) | undefined;
}>;

export type ThreadTitleSyncBodyAdmissionInput = Readonly<{
  messageId: string;
  createdAt: number;
  now: number;
  /** Skip creating a new floor row when neither choice nor floor exists yet. */
  onlyIfExisting?: boolean | undefined;
  /** When set, refuse without mutating if another body edit already advanced the floor. */
  expectedBodyEditRevision?: number | undefined;
  partitionEpoch?: string | undefined;
  resolvePartitionEpoch?: (() => string) | undefined;
}>;

export type ThreadTitleSyncBodyAdmissionResult = Readonly<{
  recorded: boolean;
  bodyEditRevision: number;
  collidingTitleFloor?: number | undefined;
  reason?: "body-edit-raced" | undefined;
}>;

export type ThreadTitleSyncAllocateTimestampResult =
  | Readonly<{
      allocated: true;
      createdAt: number;
      previousFloor: number;
      bodyEditRevision: number;
    }>
  | Readonly<{
      allocated: false;
      reason: "body-edit-raced" | "clock-skew";
      currentFloor: number;
      bodyEditRevision: number;
    }>;

export interface ThreadTitleSyncStorage {
  loadAll(): Promise<readonly StoredThreadTitleSyncRecord[]>;
  get(messageId: string): Promise<StoredThreadTitleSyncRecord | undefined>;
  saveLocalChoice(input: {
    origin: string;
    viewer: string;
    channelId: string;
    messageId: string;
    claimed: boolean;
    partitionEpoch?: string | undefined;
    resolvePartitionEpoch?: (() => string) | undefined;
    baseLiveTitleAfter?: number | undefined;
    knownOwnEditIds?: readonly string[] | undefined;
    now: number;
  }): Promise<StoredThreadTitleSyncRecord>;
  recordPrePublish(input: {
    messageId: string;
    operationId: string;
    editId: string;
    createdAt: number;
    claimed: boolean;
    sig?: string | undefined;
    leaseOwner?: string | undefined;
    leaseExpiresAt?: number | undefined;
    expectedBodyEditRevision?: number | undefined;
    now: number;
  }): Promise<
    | {
        superseded: true;
        alreadyClaimed?: boolean;
        bodyEditRaced?: boolean;
        current?: StoredThreadTitleSyncRecord | undefined;
      }
    | { superseded: false; record: StoredThreadTitleSyncRecord }
  >;
  recordTransition(input: {
    messageId: string;
    operationId: string;
    status: ThreadTitleSyncStatus;
    editId?: string | undefined;
    confirmedEditCreatedAt?: number | undefined;
    clearEditId?: boolean;
    expectedEditId?: string | undefined;
    expectedLeaseOwner?: string | undefined;
    expectedLeaseExpiresAt?: number | undefined;
    expectedUncertainLastAttemptAt?: number | undefined;
    provenUnsentBefore?: boolean | undefined;
    error?: string | undefined;
    removeUncertainEditIds?: readonly string[];
    clearLease?: boolean;
    clearLeaseOwner?: string | undefined;
    now: number;
  }): Promise<StoredThreadTitleSyncRecord | undefined>;
  updateUncertainEdit?(input: {
    messageId: string;
    editId: string;
    expectedOperationId?: string | undefined;
    requireActiveUncertain?: boolean | undefined;
    lastAttemptAt?: number | undefined;
    recoveryStopped?: true | undefined;
    recoveryChecks?: number | undefined;
    recoveryStartedAt?: number | undefined;
    leaseOwner?: string | undefined;
    leaseExpiresAt?: number | undefined;
    expectedLeaseOwner?: string | undefined;
    expectedLeaseExpiresAt?: number | undefined;
    clearLease?: boolean | undefined;
    clearLeaseOwner?: string | undefined;
    now: number;
  }): Promise<StoredThreadTitleSyncRecord | undefined>;
  pruneUncertainEdits(input: {
    messageId: string;
    editIds: readonly string[];
    confirmedEditCreatedAt?: number | undefined;
    now: number;
  }): Promise<StoredThreadTitleSyncRecord | undefined>;
  supersedePending?(input: {
    messageId: string;
    beforeMs: number;
    error: string;
    editId?: string | undefined;
    now: number;
  }): Promise<StoredThreadTitleSyncRecord | undefined>;
  purgeInvalidEpoch?(
    activeEpoch: ThreadTitleSyncEpochRead | (() => ThreadTitleSyncEpochRead),
  ): Promise<boolean>;
  readEditFloor?(
    messageId: string,
  ): Promise<ThreadTitleSyncEditFloor | undefined>;
  allocateEditTimestamp?(
    input: ThreadTitleSyncAllocateTimestampInput,
  ): Promise<ThreadTitleSyncAllocateTimestampResult>;
  recordBodyAdmission?(
    input: ThreadTitleSyncBodyAdmissionInput,
  ): Promise<ThreadTitleSyncBodyAdmissionResult>;
  recordLocalTitleEditId?(
    messageId: string,
    editId: string,
    now: number,
    options?: {
      createdAt?: number | undefined;
      partitionEpoch?: string | undefined;
      resolvePartitionEpoch?: (() => string) | undefined;
    },
  ): Promise<void>;
  readLocalPendingOutbox?(originalId: string): Promise<readonly EventData[]>;
  readLocalOutboxState?(
    originalId: string,
  ): Promise<ThreadTitleSyncLocalOutboxState>;
}

export type ThreadTitleSyncRawHttpResponse = Readonly<{
  status: number;
  headers: Record<string, string>;
  body: string;
}>;

export type ThreadTitleSyncHost =
  | Readonly<{
      kind: "broker";
      base: string;
      endpoint: string;
      liveId: () => string;
    }>
  | Readonly<{
      kind: "native-ipc";
      /** Thin background-admitted native HTTP IPC (`/query` or `/events`).
       * JSON parsing, event verification and receipt classification run off
       * the UI thread inside the sync worker. */
      http(
        path: "/query" | "/events",
        body: unknown,
        signal: AbortSignal,
      ): Promise<ThreadTitleSyncRawHttpResponse>;
      /** Thin native signing IPC (`relay_sign`). */
      sign(template: EventTemplate, signal: AbortSignal): Promise<unknown>;
      /** Thin native batch signature verification IPC (`relay_verify_signatures`). */
      verifySignatures?: SignatureVerifier | undefined;
      isNotSent?(error: unknown): boolean;
    }>;

export interface ThreadTitleSyncWorkerPort {
  postMessage(message: unknown): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onmessageerror?: ((event: unknown) => void) | null;
  terminate(): void;
}

export type ThreadTitleSyncWorkerFactory = () => ThreadTitleSyncWorkerPort;

export interface ThreadTitleSyncBroadcaster {
  postMessage(message: unknown): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  close(): void;
}

export type ThreadTitleSyncLock = <T>(
  name: string,
  run: () => Promise<T>,
) => Promise<{ acquired: false } | { acquired: true; value: T }>;
