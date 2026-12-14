import { freezeArray } from "../../shared/freeze-array";
import type { EventData } from "./events";
import type { OutgoingEvent } from "./outbox";
import {
  OUTBOX_DB,
  OUTBOX_EVENTS_STORE,
  OUTBOX_SCOPE_INDEX,
} from "./outbox-storage";
import { relayPartition } from "./partition";
import type {
  StoredThreadTitleSyncRecord,
  ThreadTitleSyncAllocateTimestampInput,
  ThreadTitleSyncAllocateTimestampResult,
  ThreadTitleSyncBodyAdmissionInput,
  ThreadTitleSyncBodyAdmissionResult,
  ThreadTitleSyncEditFloor,
  ThreadTitleSyncEpochRead,
  ThreadTitleSyncLocalOutboxState,
  ThreadTitleSyncLocalTitleDecision,
  ThreadTitleSyncRecord,
  ThreadTitleSyncStatus,
  ThreadTitleSyncStorage,
  UncertainThreadTitleEdit,
} from "./thread-title-sync-types";

export const THREAD_TITLE_SYNC_DB = "buzz-thread-title-sync-v1";
const STORE = "records";
const META_MESSAGE_ID = "__meta__";
const EDIT_FLOOR_PREFIX = "edit-floor:";
const MAX_SETTLED_RECORDS = 200;
const MAX_EDIT_FLOOR_ROWS = 512;
const MAX_KNOWN_OWN_EDIT_IDS = 16;
const MAX_LOCAL_TITLE_DECISIONS = 32;
const HEX64 = /^[0-9a-f]{64}$/;
const HEX128 = /^[0-9a-f]{128}$/;
const STATUSES = new Set<ThreadTitleSyncStatus>([
  "pending",
  "confirmed",
  "refused",
  "unknown",
]);

type DbRow = StoredThreadTitleSyncRecord & Readonly<{ scope: string }>;
type ScopeFloors = Readonly<{
  revisionFloor: number;
  versionFloor: number;
  partitionEpoch?: string;
}>;
type ScopeMetaRow = ScopeFloors &
  Readonly<{
    scope: string;
    messageId: typeof META_MESSAGE_ID;
  }>;

function parseScopeMetaRow(
  value: unknown,
  expectedScope: string,
): ScopeFloors | undefined {
  if (!value || typeof value !== "object") return undefined;
  const row = value as Record<string, unknown>;
  if (row.scope !== expectedScope || row.messageId !== META_MESSAGE_ID)
    return undefined;
  const revisionFloor =
    typeof row.revisionFloor === "number" &&
    Number.isSafeInteger(row.revisionFloor) &&
    row.revisionFloor >= 0
      ? row.revisionFloor
      : 0;
  const versionFloor =
    typeof row.versionFloor === "number" &&
    Number.isSafeInteger(row.versionFloor) &&
    row.versionFloor >= 0
      ? row.versionFloor
      : 0;
  const partitionEpoch =
    typeof row.partitionEpoch === "string" && row.partitionEpoch.length
      ? row.partitionEpoch
      : undefined;
  return Object.freeze({
    revisionFloor,
    versionFloor,
    ...(partitionEpoch !== undefined ? { partitionEpoch } : {}),
  });
}

function maxTimestamp(
  a: number | undefined,
  b: number | undefined,
): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return a > b ? a : b;
}

function mergeKnownOwnEditIds(
  existing: readonly string[] | undefined,
  ...added: readonly (string | undefined)[]
): readonly string[] | undefined {
  const list: string[] = [];
  const push = (id: string | undefined) => {
    if (!id || !HEX64.test(id)) return;
    const prev = list.indexOf(id);
    if (prev !== -1) list.splice(prev, 1);
    list.push(id);
  };
  for (const id of existing ?? []) push(id);
  for (const id of added) push(id);
  if (!list.length) return undefined;
  return freezeArray(
    list.length > MAX_KNOWN_OWN_EDIT_IDS
      ? list.slice(list.length - MAX_KNOWN_OWN_EDIT_IDS)
      : list,
  );
}

type EditFloorRow = ThreadTitleSyncEditFloor &
  Readonly<{
    scope: string;
    messageId: string;
  }>;

function editFloorKey(messageId: string): string {
  return `${EDIT_FLOOR_PREFIX}${messageId}`;
}

function isEditFloorKey(messageId: string): boolean {
  return messageId.startsWith(EDIT_FLOOR_PREFIX);
}

function mergeLocalTitleDecisions(
  existing: readonly ThreadTitleSyncLocalTitleDecision[] | undefined,
  added?: ThreadTitleSyncLocalTitleDecision,
): readonly ThreadTitleSyncLocalTitleDecision[] | undefined {
  const list: ThreadTitleSyncLocalTitleDecision[] = [];
  const push = (item: ThreadTitleSyncLocalTitleDecision | undefined) => {
    if (
      !item ||
      !HEX64.test(item.editId) ||
      !Number.isSafeInteger(item.seq) ||
      item.seq <= 0
    )
      return;
    const prev = list.findIndex((entry) => entry.editId === item.editId);
    if (prev !== -1) list.splice(prev, 1);
    list.push(Object.freeze({ editId: item.editId, seq: item.seq }));
  };
  for (const item of existing ?? []) push(item);
  push(added);
  if (!list.length) return undefined;
  return freezeArray(
    list.length > MAX_LOCAL_TITLE_DECISIONS
      ? list.slice(list.length - MAX_LOCAL_TITLE_DECISIONS)
      : list,
  );
}

function parseEditFloorRow(
  value: unknown,
  expectedScope: string,
  targetMessageId: string,
): ThreadTitleSyncEditFloor | undefined {
  if (!value || typeof value !== "object") return undefined;
  const row = value as Record<string, unknown>;
  if (
    row.scope !== expectedScope ||
    row.messageId !== editFloorKey(targetMessageId)
  )
    return undefined;
  const lastCreatedAt =
    typeof row.lastCreatedAt === "number" &&
    Number.isSafeInteger(row.lastCreatedAt) &&
    row.lastCreatedAt >= 0
      ? row.lastCreatedAt
      : 0;
  const lastTitleCreatedAt =
    typeof row.lastTitleCreatedAt === "number" &&
    Number.isSafeInteger(row.lastTitleCreatedAt) &&
    row.lastTitleCreatedAt >= 0
      ? row.lastTitleCreatedAt
      : undefined;
  const bodyEditRevision =
    typeof row.bodyEditRevision === "number" &&
    Number.isSafeInteger(row.bodyEditRevision) &&
    row.bodyEditRevision >= 0
      ? row.bodyEditRevision
      : 0;
  const decisionSeq =
    typeof row.decisionSeq === "number" &&
    Number.isSafeInteger(row.decisionSeq) &&
    row.decisionSeq >= 0
      ? row.decisionSeq
      : undefined;
  const rawTitleEditIds = Array.isArray(row.titleEditIds)
    ? row.titleEditIds.filter((id): id is string => typeof id === "string")
    : [];
  const titleEditIds = mergeKnownOwnEditIds(rawTitleEditIds) ?? freezeArray([]);
  const rawDecisions: ThreadTitleSyncLocalTitleDecision[] = [];
  if (Array.isArray(row.titleDecisions)) {
    for (const item of row.titleDecisions) {
      if (!item || typeof item !== "object") continue;
      const entry = item as Record<string, unknown>;
      if (
        typeof entry.editId === "string" &&
        HEX64.test(entry.editId) &&
        typeof entry.seq === "number" &&
        Number.isSafeInteger(entry.seq) &&
        entry.seq > 0
      ) {
        rawDecisions.push({ editId: entry.editId, seq: entry.seq });
      }
    }
  }
  const titleDecisions = mergeLocalTitleDecisions(rawDecisions);
  const partitionEpoch =
    typeof row.partitionEpoch === "string" && row.partitionEpoch.length
      ? row.partitionEpoch
      : undefined;
  const updatedAt =
    typeof row.updatedAt === "number" &&
    Number.isSafeInteger(row.updatedAt) &&
    row.updatedAt >= 0
      ? row.updatedAt
      : 0;
  return Object.freeze({
    lastCreatedAt,
    ...(lastTitleCreatedAt !== undefined ? { lastTitleCreatedAt } : {}),
    bodyEditRevision,
    ...(decisionSeq !== undefined ? { decisionSeq } : {}),
    titleEditIds,
    ...(titleDecisions ? { titleDecisions } : {}),
    ...(partitionEpoch !== undefined ? { partitionEpoch } : {}),
    updatedAt,
  });
}

function recordEditFloor(
  record: StoredThreadTitleSyncRecord | undefined,
): number {
  let floor = record?.confirmedEditCreatedAt ?? 0;
  for (const entry of record?.uncertainEdits ?? []) {
    if (entry.createdAt > floor) floor = entry.createdAt;
  }
  return floor;
}

function computeEditFloorAllocation(
  existing: ThreadTitleSyncEditFloor | undefined,
  record: StoredThreadTitleSyncRecord | undefined,
  input: ThreadTitleSyncAllocateTimestampInput,
):
  | {
      ok: true;
      nextFloor: ThreadTitleSyncEditFloor;
      result: Extract<
        ThreadTitleSyncAllocateTimestampResult,
        { allocated: true }
      >;
    }
  | {
      ok: false;
      result: Extract<
        ThreadTitleSyncAllocateTimestampResult,
        { allocated: false }
      >;
    } {
  const currentBodyEditRevision = existing?.bodyEditRevision ?? 0;
  const previousFloor = Math.max(
    existing?.lastCreatedAt ?? 0,
    recordEditFloor(record),
  );
  if (
    input.expectedBodyEditRevision !== undefined &&
    currentBodyEditRevision !== input.expectedBodyEditRevision
  ) {
    return {
      ok: false,
      result: Object.freeze({
        allocated: false as const,
        reason: "body-edit-raced" as const,
        currentFloor: previousFloor,
        bodyEditRevision: currentBodyEditRevision,
      }),
    };
  }
  const minRequired = previousFloor > 0 ? previousFloor + 1 : 0;
  const createdAt = Math.max(input.minCreatedAt, minRequired);
  if (input.maxCreatedAt !== undefined && createdAt > input.maxCreatedAt) {
    return {
      ok: false,
      result: Object.freeze({
        allocated: false as const,
        reason: "clock-skew" as const,
        currentFloor: previousFloor,
        bodyEditRevision: currentBodyEditRevision,
      }),
    };
  }
  const bodyEditRevision =
    input.source === "body"
      ? currentBodyEditRevision + 1
      : currentBodyEditRevision;
  const lastTitleCreatedAt =
    input.source === "title" || input.source === "legacy-title"
      ? Math.max(existing?.lastTitleCreatedAt ?? 0, createdAt)
      : existing?.lastTitleCreatedAt;
  const activeEpoch = input.resolvePartitionEpoch
    ? input.resolvePartitionEpoch()
    : (input.partitionEpoch ??
      record?.partitionEpoch ??
      existing?.partitionEpoch);
  const nextFloor: ThreadTitleSyncEditFloor = Object.freeze({
    lastCreatedAt: createdAt,
    ...(lastTitleCreatedAt !== undefined ? { lastTitleCreatedAt } : {}),
    bodyEditRevision,
    ...(existing?.decisionSeq !== undefined
      ? { decisionSeq: existing.decisionSeq }
      : {}),
    titleEditIds: existing?.titleEditIds ?? freezeArray([]),
    ...(existing?.titleDecisions
      ? { titleDecisions: existing.titleDecisions }
      : {}),
    ...(activeEpoch !== undefined ? { partitionEpoch: activeEpoch } : {}),
    updatedAt: input.now,
  });
  return {
    ok: true,
    nextFloor,
    result: Object.freeze({
      allocated: true as const,
      createdAt,
      previousFloor,
      bodyEditRevision,
    }),
  };
}

function computeBodyAdmission(
  existing: ThreadTitleSyncEditFloor | undefined,
  record: StoredThreadTitleSyncRecord | undefined,
  input: ThreadTitleSyncBodyAdmissionInput,
): {
  nextFloor?: ThreadTitleSyncEditFloor | undefined;
  result: ThreadTitleSyncBodyAdmissionResult;
} {
  const currentRevision = existing?.bodyEditRevision ?? 0;
  if (
    input.expectedBodyEditRevision !== undefined &&
    currentRevision !== input.expectedBodyEditRevision
  ) {
    return {
      result: Object.freeze({
        recorded: false,
        bodyEditRevision: currentRevision,
        reason: "body-edit-raced",
      }),
    };
  }
  if (input.onlyIfExisting && !existing && !record) {
    return {
      result: Object.freeze({
        recorded: false,
        bodyEditRevision: 0,
      }),
    };
  }
  const activeEpoch = input.resolvePartitionEpoch
    ? input.resolvePartitionEpoch()
    : (input.partitionEpoch ??
      record?.partitionEpoch ??
      existing?.partitionEpoch);
  const titleFloor = Math.max(
    existing?.lastTitleCreatedAt ?? 0,
    recordEditFloor(record),
  );
  const collidingTitleFloor =
    titleFloor >= input.createdAt ? titleFloor : undefined;
  const bodyEditRevision = (existing?.bodyEditRevision ?? 0) + 1;
  const lastCreatedAt = Math.max(
    existing?.lastCreatedAt ?? 0,
    titleFloor,
    input.createdAt,
    collidingTitleFloor !== undefined ? collidingTitleFloor + 1 : 0,
  );
  const nextFloor: ThreadTitleSyncEditFloor = Object.freeze({
    lastCreatedAt,
    ...(existing?.lastTitleCreatedAt !== undefined
      ? { lastTitleCreatedAt: existing.lastTitleCreatedAt }
      : {}),
    bodyEditRevision,
    ...(existing?.decisionSeq !== undefined
      ? { decisionSeq: existing.decisionSeq }
      : {}),
    titleEditIds: existing?.titleEditIds ?? freezeArray([]),
    ...(existing?.titleDecisions
      ? { titleDecisions: existing.titleDecisions }
      : {}),
    ...(activeEpoch !== undefined ? { partitionEpoch: activeEpoch } : {}),
    updatedAt: Math.max(existing?.updatedAt ?? 0, input.now),
  });
  return {
    nextFloor,
    result: Object.freeze({
      recorded: true,
      bodyEditRevision,
      ...(collidingTitleFloor !== undefined ? { collidingTitleFloor } : {}),
    }),
  };
}

function advanceEditFloor(
  existing: ThreadTitleSyncEditFloor | undefined,
  patch: {
    lastCreatedAt?: number | undefined;
    lastTitleCreatedAt?: number | undefined;
    addTitleEditId?: string | undefined;
    bumpDecisionSeq?: boolean | undefined;
    addLocalTitleDecisionEditId?: string | undefined;
    partitionEpoch?: string | undefined;
    now: number;
  },
): { floor: ThreadTitleSyncEditFloor; decisionSeq?: number | undefined } {
  const lastCreatedAt = Math.max(
    existing?.lastCreatedAt ?? 0,
    patch.lastCreatedAt ?? 0,
    patch.lastTitleCreatedAt ?? 0,
  );
  const lastTitleCreatedAt =
    patch.lastTitleCreatedAt !== undefined
      ? Math.max(existing?.lastTitleCreatedAt ?? 0, patch.lastTitleCreatedAt)
      : existing?.lastTitleCreatedAt;
  const nextSeq =
    patch.bumpDecisionSeq || patch.addLocalTitleDecisionEditId
      ? (existing?.decisionSeq ?? 0) + 1
      : existing?.decisionSeq;
  const titleEditIds =
    mergeKnownOwnEditIds(
      existing?.titleEditIds,
      patch.addTitleEditId,
      patch.addLocalTitleDecisionEditId,
    ) ?? freezeArray([]);
  const titleDecisions =
    patch.addLocalTitleDecisionEditId && nextSeq !== undefined
      ? mergeLocalTitleDecisions(existing?.titleDecisions, {
          editId: patch.addLocalTitleDecisionEditId,
          seq: nextSeq,
        })
      : existing?.titleDecisions;
  const partitionEpoch = patch.partitionEpoch ?? existing?.partitionEpoch;
  const floor: ThreadTitleSyncEditFloor = Object.freeze({
    lastCreatedAt,
    ...(lastTitleCreatedAt !== undefined ? { lastTitleCreatedAt } : {}),
    bodyEditRevision: existing?.bodyEditRevision ?? 0,
    ...(nextSeq !== undefined ? { decisionSeq: nextSeq } : {}),
    titleEditIds,
    ...(titleDecisions ? { titleDecisions } : {}),
    ...(partitionEpoch !== undefined ? { partitionEpoch } : {}),
    updatedAt: Math.max(existing?.updatedAt ?? 0, patch.now),
  });
  return { floor, decisionSeq: nextSeq };
}

function parseUncertainEdit(
  value: unknown,
): UncertainThreadTitleEdit | undefined {
  if (!value || typeof value !== "object") return undefined;
  const item = value as Record<string, unknown>;
  if (
    typeof item.editId !== "string" ||
    !HEX64.test(item.editId) ||
    typeof item.createdAt !== "number" ||
    !Number.isSafeInteger(item.createdAt) ||
    item.createdAt < 0 ||
    typeof item.claimed !== "boolean" ||
    typeof item.operationId !== "string" ||
    !item.operationId.length
  )
    return undefined;
  const recordedAt =
    typeof item.recordedAt === "number" && Number.isFinite(item.recordedAt)
      ? item.recordedAt
      : undefined;
  const lastAttemptAt =
    typeof item.lastAttemptAt === "number" &&
    Number.isFinite(item.lastAttemptAt)
      ? item.lastAttemptAt
      : undefined;
  const sig =
    typeof item.sig === "string" && HEX128.test(item.sig)
      ? item.sig
      : undefined;
  const recoveryStopped = item.recoveryStopped === true ? true : undefined;
  const recoveryChecks =
    typeof item.recoveryChecks === "number" &&
    Number.isSafeInteger(item.recoveryChecks) &&
    item.recoveryChecks >= 0
      ? item.recoveryChecks
      : undefined;
  const recoveryStartedAt =
    typeof item.recoveryStartedAt === "number" &&
    Number.isFinite(item.recoveryStartedAt)
      ? item.recoveryStartedAt
      : undefined;
  return Object.freeze({
    editId: item.editId,
    createdAt: item.createdAt,
    claimed: item.claimed,
    operationId: item.operationId,
    ...(recordedAt !== undefined ? { recordedAt } : {}),
    ...(lastAttemptAt !== undefined ? { lastAttemptAt } : {}),
    ...(sig ? { sig } : {}),
    ...(recoveryStopped ? { recoveryStopped } : {}),
    ...(recoveryChecks !== undefined ? { recoveryChecks } : {}),
    ...(recoveryStartedAt !== undefined ? { recoveryStartedAt } : {}),
  });
}

export function parseStoredThreadTitleSyncRecord(
  value: unknown,
  expectedScope: string,
): StoredThreadTitleSyncRecord | undefined {
  if (!value || typeof value !== "object") return undefined;
  const row = value as Record<string, unknown>;
  if (
    typeof row.operationId !== "string" ||
    !row.operationId.length ||
    typeof row.revision !== "number" ||
    !Number.isSafeInteger(row.revision) ||
    row.revision < 1 ||
    typeof row.origin !== "string" ||
    !row.origin.length ||
    typeof row.viewer !== "string" ||
    !HEX64.test(row.viewer) ||
    typeof row.channelId !== "string" ||
    !row.channelId.length ||
    typeof row.messageId !== "string" ||
    !HEX64.test(row.messageId) ||
    typeof row.claimed !== "boolean" ||
    row.durability !== "saved" ||
    typeof row.status !== "string" ||
    !STATUSES.has(row.status as ThreadTitleSyncStatus) ||
    typeof row.updatedAt !== "number" ||
    !Number.isFinite(row.updatedAt)
  )
    return undefined;
  if (relayPartition(row.origin, row.viewer) !== expectedScope)
    return undefined;
  if (
    row.editId !== undefined &&
    (typeof row.editId !== "string" || !HEX64.test(row.editId))
  )
    return undefined;
  if (row.error !== undefined && typeof row.error !== "string")
    return undefined;
  if (
    row.version !== undefined &&
    (typeof row.version !== "number" ||
      !Number.isSafeInteger(row.version) ||
      row.version < 1)
  )
    return undefined;
  const choiceSavedAt =
    typeof row.choiceSavedAt === "number" && Number.isFinite(row.choiceSavedAt)
      ? row.choiceSavedAt
      : undefined;
  const confirmedEditCreatedAt =
    typeof row.confirmedEditCreatedAt === "number" &&
    Number.isSafeInteger(row.confirmedEditCreatedAt) &&
    row.confirmedEditCreatedAt >= 0
      ? row.confirmedEditCreatedAt
      : undefined;
  const partitionEpoch =
    typeof row.partitionEpoch === "string" && row.partitionEpoch.length
      ? row.partitionEpoch
      : undefined;
  const baseLiveTitleAfter =
    typeof row.baseLiveTitleAfter === "number" &&
    Number.isSafeInteger(row.baseLiveTitleAfter) &&
    row.baseLiveTitleAfter >= 0
      ? row.baseLiveTitleAfter
      : undefined;
  const leaseOwner =
    typeof row.leaseOwner === "string" && row.leaseOwner.length
      ? row.leaseOwner
      : undefined;
  const leaseExpiresAt =
    typeof row.leaseExpiresAt === "number" &&
    Number.isFinite(row.leaseExpiresAt)
      ? row.leaseExpiresAt
      : undefined;
  let uncertainEdits: readonly UncertainThreadTitleEdit[] | undefined;
  if (row.uncertainEdits !== undefined) {
    if (!Array.isArray(row.uncertainEdits)) return undefined;
    const parsed: UncertainThreadTitleEdit[] = [];
    for (const item of row.uncertainEdits) {
      const entry = parseUncertainEdit(item);
      if (!entry) return undefined;
      parsed.push(entry);
    }
    if (parsed.length) uncertainEdits = freezeArray(parsed);
  }
  let knownOwnEditIds: readonly string[] | undefined;
  if (row.knownOwnEditIds !== undefined) {
    if (!Array.isArray(row.knownOwnEditIds)) return undefined;
    const ids: string[] = [];
    for (const item of row.knownOwnEditIds) {
      if (typeof item !== "string" || !HEX64.test(item)) return undefined;
      ids.push(item);
    }
    knownOwnEditIds = mergeKnownOwnEditIds(ids);
  }
  const decisionSeq =
    typeof row.decisionSeq === "number" &&
    Number.isSafeInteger(row.decisionSeq) &&
    row.decisionSeq > 0
      ? row.decisionSeq
      : undefined;
  let supersededByEditIds: readonly string[] | undefined;
  if (row.supersededByEditIds !== undefined) {
    if (!Array.isArray(row.supersededByEditIds)) return undefined;
    const ids: string[] = [];
    for (const item of row.supersededByEditIds) {
      if (typeof item !== "string" || !HEX64.test(item)) return undefined;
      ids.push(item);
    }
    supersededByEditIds = mergeKnownOwnEditIds(ids);
  }
  return Object.freeze({
    operationId: row.operationId,
    revision: row.revision,
    origin: row.origin,
    viewer: row.viewer,
    channelId: row.channelId,
    messageId: row.messageId,
    claimed: row.claimed,
    durability: "saved" as const,
    status: row.status as ThreadTitleSyncStatus,
    ...(row.editId !== undefined ? { editId: row.editId } : {}),
    ...(row.error !== undefined ? { error: row.error } : {}),
    updatedAt: row.updatedAt,
    version: row.version ?? 1,
    ...(choiceSavedAt !== undefined ? { choiceSavedAt } : {}),
    ...(confirmedEditCreatedAt !== undefined ? { confirmedEditCreatedAt } : {}),
    ...(partitionEpoch !== undefined ? { partitionEpoch } : {}),
    ...(baseLiveTitleAfter !== undefined ? { baseLiveTitleAfter } : {}),
    ...(leaseOwner !== undefined ? { leaseOwner } : {}),
    ...(leaseExpiresAt !== undefined ? { leaseExpiresAt } : {}),
    ...(uncertainEdits?.length ? { uncertainEdits } : {}),
    ...(knownOwnEditIds?.length ? { knownOwnEditIds } : {}),
    ...(decisionSeq !== undefined ? { decisionSeq } : {}),
    ...(supersededByEditIds?.length ? { supersededByEditIds } : {}),
  });
}

export function toPublicThreadTitleSyncRecord(
  record: StoredThreadTitleSyncRecord,
): ThreadTitleSyncRecord {
  return Object.freeze({
    operationId: record.operationId,
    revision: record.revision,
    origin: record.origin,
    viewer: record.viewer,
    channelId: record.channelId,
    messageId: record.messageId,
    claimed: record.claimed,
    durability: record.durability,
    status: record.status,
    ...(record.editId !== undefined ? { editId: record.editId } : {}),
    ...(record.error !== undefined ? { error: record.error } : {}),
    updatedAt: record.updatedAt,
  });
}

export function samePublicThreadTitleSyncRecord(
  a: ThreadTitleSyncRecord | undefined,
  b: ThreadTitleSyncRecord | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.operationId === b.operationId &&
    a.revision === b.revision &&
    a.origin === b.origin &&
    a.viewer === b.viewer &&
    a.channelId === b.channelId &&
    a.messageId === b.messageId &&
    a.claimed === b.claimed &&
    a.durability === b.durability &&
    a.status === b.status &&
    a.editId === b.editId &&
    a.error === b.error &&
    a.updatedAt === b.updatedAt
  );
}

function mergeUncertain(
  existing: readonly UncertainThreadTitleEdit[] | undefined,
  added?: UncertainThreadTitleEdit,
  removeIds?: readonly string[],
): readonly UncertainThreadTitleEdit[] | undefined {
  const removed = removeIds?.length ? new Set(removeIds) : undefined;
  const list: UncertainThreadTitleEdit[] = [];
  for (const item of existing ?? []) {
    if (removed?.has(item.editId)) continue;
    if (added && item.editId === added.editId) continue;
    list.push(item);
  }
  if (added && !removed?.has(added.editId)) list.push(added);
  return list.length ? freezeArray(list) : undefined;
}

function nextLocalChoiceRecord(
  existing: StoredThreadTitleSyncRecord | undefined,
  input: {
    origin: string;
    viewer: string;
    channelId: string;
    messageId: string;
    claimed: boolean;
    partitionEpoch?: string | undefined;
    baseLiveTitleAfter?: number | undefined;
    knownOwnEditIds?: readonly string[] | undefined;
    decisionSeq?: number | undefined;
    now: number;
  },
  floors?: ScopeFloors,
): StoredThreadTitleSyncRecord {
  if (existing && existing.channelId !== input.channelId)
    throw new Error("Message channel does not match saved thread-title state");
  const uncertainEdits = existing?.uncertainEdits?.length
    ? existing.uncertainEdits
    : undefined;
  const knownOwnEditIds = mergeKnownOwnEditIds(
    existing?.knownOwnEditIds,
    ...(existing?.uncertainEdits?.map((entry) => entry.editId) ?? []),
    ...(input.knownOwnEditIds ?? []),
  );
  const partitionEpoch = input.partitionEpoch ?? existing?.partitionEpoch;
  const baseRevision = Math.max(
    existing?.revision ?? 0,
    floors?.revisionFloor ?? 0,
  );
  const baseVersion = Math.max(
    existing?.version ?? 0,
    floors?.versionFloor ?? 0,
  );
  return Object.freeze({
    operationId: crypto.randomUUID(),
    revision: baseRevision + 1,
    origin: input.origin,
    viewer: input.viewer,
    channelId: input.channelId,
    messageId: input.messageId,
    claimed: input.claimed,
    durability: "saved" as const,
    status: "pending" as const,
    updatedAt: input.now,
    choiceSavedAt: input.now,
    ...(existing?.confirmedEditCreatedAt !== undefined
      ? { confirmedEditCreatedAt: existing.confirmedEditCreatedAt }
      : {}),
    version: baseVersion + 1,
    ...(partitionEpoch !== undefined ? { partitionEpoch } : {}),
    ...(input.baseLiveTitleAfter !== undefined
      ? { baseLiveTitleAfter: input.baseLiveTitleAfter }
      : {}),
    ...(uncertainEdits ? { uncertainEdits } : {}),
    ...(knownOwnEditIds ? { knownOwnEditIds } : {}),
    ...(input.decisionSeq !== undefined
      ? { decisionSeq: input.decisionSeq }
      : {}),
  });
}

function applyPrePublish(
  current: StoredThreadTitleSyncRecord | undefined,
  input: {
    operationId: string;
    editId: string;
    createdAt: number;
    claimed: boolean;
    sig?: string | undefined;
    leaseOwner?: string | undefined;
    leaseExpiresAt?: number | undefined;
    now: number;
  },
):
  | {
      superseded: true;
      alreadyClaimed?: boolean;
      current?: StoredThreadTitleSyncRecord | undefined;
    }
  | { superseded: false; record: StoredThreadTitleSyncRecord } {
  if (!current || current.operationId !== input.operationId)
    return { superseded: true, current };
  // Atomic cross-window deduplication: if another window already claimed this
  // exact operationId (even without navigator.locks), never persist or send a
  // second event ID for the same local choice.
  if (
    current.status !== "pending" ||
    current.editId !== undefined ||
    (current.leaseOwner !== undefined &&
      input.leaseOwner !== undefined &&
      current.leaseOwner !== input.leaseOwner &&
      current.leaseExpiresAt !== undefined &&
      current.leaseExpiresAt > input.now) ||
    current.uncertainEdits?.some(
      (entry) => entry.operationId === input.operationId,
    )
  )
    return { superseded: true, alreadyClaimed: true, current };
  const sig =
    typeof input.sig === "string" && HEX128.test(input.sig)
      ? input.sig
      : undefined;
  const uncertainEdits = mergeUncertain(current.uncertainEdits, {
    editId: input.editId,
    createdAt: input.createdAt,
    claimed: input.claimed,
    operationId: input.operationId,
    recordedAt: input.now,
    lastAttemptAt: input.now,
    ...(sig ? { sig } : {}),
  });
  const knownOwnEditIds = mergeKnownOwnEditIds(
    current.knownOwnEditIds,
    input.editId,
  );
  const record: StoredThreadTitleSyncRecord = Object.freeze({
    ...current,
    editId: input.editId,
    updatedAt: input.now,
    version: (current.version ?? 0) + 1,
    ...(input.leaseOwner !== undefined ? { leaseOwner: input.leaseOwner } : {}),
    ...(input.leaseExpiresAt !== undefined
      ? { leaseExpiresAt: input.leaseExpiresAt }
      : {}),
    ...(uncertainEdits ? { uncertainEdits } : {}),
    ...(knownOwnEditIds ? { knownOwnEditIds } : {}),
  });
  return { superseded: false, record };
}

function applyTransition(
  current: StoredThreadTitleSyncRecord | undefined,
  input: {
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
  },
): { changed: boolean; record: StoredThreadTitleSyncRecord | undefined } {
  if (!current) return { changed: false, record: undefined };
  if (input.provenUnsentBefore) {
    if (
      current.operationId !== input.operationId ||
      current.status !== "pending"
    ) {
      return { changed: false, record: current };
    }
    if (
      input.expectedEditId !== undefined &&
      current.editId !== input.expectedEditId
    ) {
      return { changed: false, record: current };
    }
    if (
      input.expectedLeaseOwner !== undefined &&
      current.leaseOwner !== input.expectedLeaseOwner
    ) {
      return { changed: false, record: current };
    }
    if (
      input.expectedLeaseExpiresAt !== undefined &&
      current.leaseExpiresAt !== input.expectedLeaseExpiresAt
    ) {
      return { changed: false, record: current };
    }
    if (input.expectedUncertainLastAttemptAt !== undefined) {
      const targetEditId = input.expectedEditId ?? current.editId;
      const entry = targetEditId
        ? current.uncertainEdits?.find((item) => item.editId === targetEditId)
        : undefined;
      if (
        !entry ||
        entry.lastAttemptAt !== input.expectedUncertainLastAttemptAt
      )
        return { changed: false, record: current };
    }
  }
  const uncertainEdits = mergeUncertain(
    current.uncertainEdits,
    undefined,
    input.removeUncertainEditIds,
  );
  const uncertainChanged =
    (uncertainEdits?.length ?? 0) !== (current.uncertainEdits?.length ?? 0);
  const confirmedEditCreatedAt = maxTimestamp(
    current.confirmedEditCreatedAt,
    input.confirmedEditCreatedAt,
  );
  const confirmedAtChanged =
    confirmedEditCreatedAt !== current.confirmedEditCreatedAt;
  // Preserve every edit ID previously persisted in `uncertainEdits` (which only
  // holds edits signed by this device's thread-title sync) so a subsequent Undo
  // never mistakes our own preceding claim for another device's title edit.
  const knownOwnEditIds = mergeKnownOwnEditIds(
    current.knownOwnEditIds,
    ...(current.uncertainEdits?.map((entry) => entry.editId) ?? []),
  );
  if (current.operationId !== input.operationId) {
    if (!uncertainChanged && !confirmedAtChanged)
      return { changed: false, record: current };
    const { uncertainEdits: _old, ...base } = current;
    return {
      changed: true,
      record: Object.freeze({
        ...base,
        version: (current.version ?? 0) + 1,
        ...(confirmedEditCreatedAt !== undefined
          ? { confirmedEditCreatedAt }
          : {}),
        ...(uncertainEdits ? { uncertainEdits } : {}),
        ...(knownOwnEditIds ? { knownOwnEditIds } : {}),
      }),
    };
  }
  // Never downgrade an already-confirmed operation back to pending/unknown/refused
  // (e.g. a late peer window's failed recovery attempt after another window confirmed).
  if (current.status === "confirmed" && input.status !== "confirmed") {
    if (!uncertainChanged && !confirmedAtChanged)
      return { changed: false, record: current };
    const { uncertainEdits: _old, ...base } = current;
    return {
      changed: true,
      record: Object.freeze({
        ...base,
        version: (current.version ?? 0) + 1,
        ...(confirmedEditCreatedAt !== undefined
          ? { confirmedEditCreatedAt }
          : {}),
        ...(uncertainEdits ? { uncertainEdits } : {}),
        ...(knownOwnEditIds ? { knownOwnEditIds } : {}),
      }),
    };
  }
  const nextEditId = input.clearEditId
    ? undefined
    : input.editId !== undefined
      ? input.editId
      : current.editId;
  const otherHoldsLiveLease =
    current.leaseOwner !== undefined &&
    input.clearLeaseOwner !== undefined &&
    current.leaseOwner !== input.clearLeaseOwner &&
    current.leaseExpiresAt !== undefined &&
    current.leaseExpiresAt > input.now;
  const keepLease =
    (input.status === "pending" || input.status === "unknown") &&
    (!input.clearLease || otherHoldsLiveLease);
  const record: StoredThreadTitleSyncRecord = Object.freeze({
    operationId: current.operationId,
    revision: current.revision,
    origin: current.origin,
    viewer: current.viewer,
    channelId: current.channelId,
    messageId: current.messageId,
    claimed: current.claimed,
    durability: "saved" as const,
    status: input.status,
    ...(nextEditId !== undefined ? { editId: nextEditId } : {}),
    ...(input.error !== undefined ? { error: input.error } : {}),
    updatedAt: input.now,
    version: (current.version ?? 0) + 1,
    ...(current.choiceSavedAt !== undefined
      ? { choiceSavedAt: current.choiceSavedAt }
      : {}),
    ...(confirmedEditCreatedAt !== undefined ? { confirmedEditCreatedAt } : {}),
    ...(current.partitionEpoch !== undefined
      ? { partitionEpoch: current.partitionEpoch }
      : {}),
    ...(current.baseLiveTitleAfter !== undefined
      ? { baseLiveTitleAfter: current.baseLiveTitleAfter }
      : {}),
    ...(keepLease && current.leaseOwner !== undefined
      ? { leaseOwner: current.leaseOwner }
      : {}),
    ...(keepLease && current.leaseExpiresAt !== undefined
      ? { leaseExpiresAt: current.leaseExpiresAt }
      : {}),
    ...(uncertainEdits ? { uncertainEdits } : {}),
    ...(knownOwnEditIds ? { knownOwnEditIds } : {}),
    ...(current.decisionSeq !== undefined
      ? { decisionSeq: current.decisionSeq }
      : {}),
    ...(current.supersededByEditIds?.length
      ? { supersededByEditIds: current.supersededByEditIds }
      : {}),
  });
  return { changed: true, record };
}

function applyUncertainEditUpdate(
  current: StoredThreadTitleSyncRecord | undefined,
  input: {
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
  },
): { changed: boolean; record: StoredThreadTitleSyncRecord | undefined } {
  if (!current) return { changed: false, record: undefined };
  if (
    input.expectedOperationId !== undefined &&
    current.operationId !== input.expectedOperationId
  ) {
    return { changed: false, record: current };
  }
  if (
    input.expectedLeaseOwner !== undefined &&
    current.leaseOwner !== input.expectedLeaseOwner
  ) {
    return { changed: false, record: current };
  }
  if (
    input.expectedLeaseExpiresAt !== undefined &&
    current.leaseExpiresAt !== input.expectedLeaseExpiresAt
  ) {
    return { changed: false, record: current };
  }
  if (input.requireActiveUncertain) {
    const hasActiveEntry =
      current.uncertainEdits?.some(
        (entry) => entry.editId === input.editId && !entry.recoveryStopped,
      ) ?? false;
    if (
      (current.status !== "pending" && current.status !== "unknown") ||
      !hasActiveEntry
    ) {
      return { changed: false, record: current };
    }
  }
  // Atomic multi-window lease CAS: when acquiring a lease for uncertain edit
  // recovery, refuse to overwrite another window's live lease so two windows
  // racing without Web Locks never both enter publishSignedEvent.
  if (
    !input.clearLease &&
    input.leaseOwner !== undefined &&
    current.leaseOwner !== undefined &&
    current.leaseOwner !== input.leaseOwner &&
    current.leaseExpiresAt !== undefined &&
    current.leaseExpiresAt > input.now
  ) {
    return { changed: false, record: current };
  }
  let entryChanged = false;
  const nextUncertain = current.uncertainEdits?.map((entry) => {
    if (entry.editId !== input.editId) return entry;
    const next: UncertainThreadTitleEdit = Object.freeze({
      ...entry,
      ...(input.lastAttemptAt !== undefined
        ? { lastAttemptAt: input.lastAttemptAt }
        : {}),
      ...(input.recoveryStopped ? { recoveryStopped: true as const } : {}),
      ...(input.recoveryChecks !== undefined
        ? { recoveryChecks: input.recoveryChecks }
        : {}),
      ...(input.recoveryStartedAt !== undefined
        ? { recoveryStartedAt: input.recoveryStartedAt }
        : {}),
    });
    if (
      next.lastAttemptAt !== entry.lastAttemptAt ||
      next.recoveryStopped !== entry.recoveryStopped ||
      next.recoveryChecks !== entry.recoveryChecks ||
      next.recoveryStartedAt !== entry.recoveryStartedAt
    ) {
      entryChanged = true;
    }
    return next;
  });
  const otherHoldsLiveLease =
    input.clearLease &&
    input.clearLeaseOwner !== undefined &&
    current.leaseOwner !== undefined &&
    current.leaseOwner !== input.clearLeaseOwner &&
    current.leaseExpiresAt !== undefined &&
    current.leaseExpiresAt > input.now;
  const nextLeaseOwner =
    input.clearLease && !otherHoldsLiveLease
      ? undefined
      : input.leaseOwner !== undefined
        ? input.leaseOwner
        : current.leaseOwner;
  const nextLeaseExpiresAt =
    input.clearLease && !otherHoldsLiveLease
      ? undefined
      : input.leaseExpiresAt !== undefined
        ? input.leaseExpiresAt
        : current.leaseExpiresAt;
  const leaseChanged =
    nextLeaseOwner !== current.leaseOwner ||
    nextLeaseExpiresAt !== current.leaseExpiresAt;
  if (!entryChanged && !leaseChanged)
    return { changed: false, record: current };
  const {
    leaseOwner: _oldOwner,
    leaseExpiresAt: _oldExp,
    uncertainEdits: _oldUncertain,
    ...base
  } = current;
  return {
    changed: true,
    record: Object.freeze({
      ...base,
      version: (current.version ?? 0) + 1,
      ...(nextLeaseOwner !== undefined ? { leaseOwner: nextLeaseOwner } : {}),
      ...(nextLeaseExpiresAt !== undefined
        ? { leaseExpiresAt: nextLeaseExpiresAt }
        : {}),
      ...(nextUncertain?.length
        ? { uncertainEdits: freezeArray(nextUncertain) }
        : {}),
    }),
  };
}

function applySupersedePending(
  current: StoredThreadTitleSyncRecord | undefined,
  input: {
    beforeMs: number;
    error: string;
    editId?: string | undefined;
    now: number;
  },
): { changed: boolean; record: StoredThreadTitleSyncRecord | undefined } {
  if (!current) return { changed: false, record: undefined };
  // Keep later local title edits separate from `knownOwnEditIds` (which only
  // tracks predecessors that an Undo may overwrite) so an in-flight claim that
  // later retries after PublishNotSent still yields to the newer edit.
  const supersededByEditIds = input.editId
    ? mergeKnownOwnEditIds(current.supersededByEditIds, input.editId)
    : current.supersededByEditIds;
  const supersededChanged =
    supersededByEditIds !== current.supersededByEditIds &&
    (supersededByEditIds?.length !== current.supersededByEditIds?.length ||
      supersededByEditIds?.some(
        (id, idx) => current.supersededByEditIds?.[idx] !== id,
      ));
  const canSupersede =
    current.status === "pending" &&
    // Never overwrite an ambiguous in-flight / pre-publish send with refused.
    current.editId === undefined &&
    !current.uncertainEdits?.some(
      (entry) => entry.operationId === current.operationId,
    ) &&
    (current.choiceSavedAt ?? current.updatedAt) <= input.beforeMs;
  if (!canSupersede) {
    if (!supersededChanged) return { changed: false, record: current };
    return {
      changed: true,
      record: Object.freeze({
        ...current,
        version: (current.version ?? 0) + 1,
        ...(supersededByEditIds ? { supersededByEditIds } : {}),
      }),
    };
  }
  const { leaseOwner: _o, leaseExpiresAt: _e, editId: _id, ...base } = current;
  return {
    changed: true,
    record: Object.freeze({
      ...base,
      status: "refused" as const,
      error: input.error,
      updatedAt: input.now,
      version: (current.version ?? 0) + 1,
      ...(supersededByEditIds ? { supersededByEditIds } : {}),
    }),
  };
}

function isEvictableSettled(record: StoredThreadTitleSyncRecord): boolean {
  return (
    (record.status === "confirmed" || record.status === "refused") &&
    !(record.uncertainEdits?.length ?? 0)
  );
}

function selectSettledEvictions(
  records: readonly StoredThreadTitleSyncRecord[],
  keepMessageId: string,
): string[] {
  const candidates = records.filter(
    (record) =>
      record.messageId !== keepMessageId && isEvictableSettled(record),
  );
  // Keep at most MAX_SETTLED_RECORDS total settled records (including keepMessageId if settled).
  const keepCount = records.some(
    (record) =>
      record.messageId === keepMessageId && isEvictableSettled(record),
  )
    ? MAX_SETTLED_RECORDS - 1
    : MAX_SETTLED_RECORDS;
  if (candidates.length <= keepCount) return [];
  candidates.sort(
    (a, b) =>
      a.updatedAt - b.updatedAt || a.messageId.localeCompare(b.messageId),
  );
  return candidates
    .slice(0, candidates.length - Math.max(0, keepCount))
    .map((record) => record.messageId);
}

function openDatabase() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB is unavailable"));
      return;
    }
    const request = indexedDB.open(THREAD_TITLE_SYNC_DB, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, {
          keyPath: ["scope", "messageId"],
        }).createIndex("scope", "scope");
      }
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () =>
      reject(
        request.error ?? new Error("Could not open thread-title sync store"),
      );
    request.onblocked = () =>
      reject(
        new Error(
          "Close other Buzz windows to upgrade thread-title sync storage",
        ),
      );
  });
}

/** Read-only peek at local kind 9 / 40003 / 5 / 9005 outbox entries for
 * `originalId` without ever mutating `buzz-outbox-v2`. Returns both unsettled
 * entries (including retryable `refused` rows so conflicting title syncs defer
 * until retried to `seen` or discarded) and settled `seen` entries (so preflight
 * can detect peer-window edits that settled mid-preflight and recognize local
 * legacy title edits without blocking on already-settled rows). Only positive
 * absence permits an empty result; enumeration, open, blocked, and transaction
 * failures reject so preflight retries instead of signing against stale state. */
async function readLocalOutboxStateForScope(
  scope: string,
  originalId: string,
): Promise<ThreadTitleSyncLocalOutboxState> {
  if (typeof indexedDB === "undefined") return { pending: [], seen: [] };
  if (typeof indexedDB.databases === "function") {
    const list = await indexedDB.databases();
    if (!list.some((info) => info.name === OUTBOX_DB))
      return { pending: [], seen: [] };
  }
  return new Promise<ThreadTitleSyncLocalOutboxState>((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(OUTBOX_DB);
    } catch (error) {
      reject(error);
      return;
    }
    let missingDatabase = false;
    request.onupgradeneeded = (event) => {
      // Never mutate or initialize buzz-outbox-v2 from a read-only peek.
      if (event.oldVersion === 0) missingDatabase = true;
      request.transaction?.abort();
    };
    request.onerror = () => {
      if (missingDatabase) {
        resolve({ pending: [], seen: [] });
        return;
      }
      reject(request.error ?? new Error("Could not open local outbox"));
    };
    request.onblocked = () =>
      reject(new Error("Local outbox read is blocked by another connection"));
    request.onsuccess = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(OUTBOX_EVENTS_STORE)) {
        db.close();
        resolve({ pending: [], seen: [] });
        return;
      }
      try {
        const tx = db.transaction([OUTBOX_EVENTS_STORE], "readonly");
        const query = tx
          .objectStore(OUTBOX_EVENTS_STORE)
          .index(OUTBOX_SCOPE_INDEX)
          .getAll(IDBKeyRange.only(scope));
        tx.oncomplete = () => {
          db.close();
          const rows = (query.result ?? []) as Array<{
            operation?: OutgoingEvent;
          }>;
          const pending: EventData[] = [];
          const seen: EventData[] = [];
          for (const row of rows) {
            const op = row?.operation;
            if (!op) continue;
            const event = op.signed ?? op.event;
            if (!event) continue;
            const isSeen = op.delivery === "seen";
            if (event.kind === 9) {
              if (
                !isSeen &&
                (op.event?.id === originalId ||
                  op.signed?.id === originalId ||
                  event.id === originalId)
              )
                pending.push(event);
              continue;
            }
            if (event.kind !== 40003 && event.kind !== 5 && event.kind !== 9005)
              continue;
            if (
              event.kind === 40003 &&
              !event.tags.some(([n, v]) => n === "e" && v === originalId)
            )
              continue;
            if (isSeen) seen.push(event);
            else pending.push(event);
          }
          resolve({ pending, seen });
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error ?? new Error("Local outbox read failed"));
        };
        tx.onabort = () => {
          db.close();
          reject(tx.error ?? new Error("Local outbox read aborted"));
        };
      } catch (error) {
        db.close();
        reject(error);
      }
    };
  });
}

export async function purgeThreadTitleSyncStorage(scope: string) {
  if (typeof indexedDB === "undefined") return;
  if (typeof indexedDB.databases === "function") {
    try {
      const list = await indexedDB.databases();
      if (!list.some((info) => info.name === THREAD_TITLE_SYNC_DB)) return;
    } catch {
      // Fall through to open and purge.
    }
  }
  const db = await openDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE], "readwrite", {
        durability: "strict",
      });
      const store = tx.objectStore(STORE);
      const keys = store.index("scope").getAllKeys(IDBKeyRange.only(scope));
      keys.onsuccess = () => {
        for (const key of keys.result) store.delete(key);
      };
      tx.oncomplete = () => resolve();
      tx.onabort = () =>
        reject(tx.error ?? new Error("Thread-title sync purge aborted"));
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export function browserThreadTitleSyncStorage(
  scope: string,
): ThreadTitleSyncStorage {
  let database: Promise<IDBDatabase> | undefined;
  const open = () => {
    if (database) return database;
    const opening = openDatabase()
      .then((db) => {
        const reset = () => {
          if (database === opening) database = undefined;
        };
        db.onversionchange = () => {
          reset();
          db.close();
        };
        db.onclose = reset;
        return db;
      })
      .catch((error) => {
        if (database === opening) database = undefined;
        throw error;
      });
    database = opening;
    return opening;
  };

  async function openTransaction(
    mode: IDBTransactionMode,
    options?: IDBTransactionOptions,
  ): Promise<IDBTransaction> {
    const db = await open();
    try {
      return options
        ? db.transaction([STORE], mode, options)
        : db.transaction([STORE], mode);
    } catch (error) {
      if (
        error instanceof Error &&
        (error.name === "InvalidStateError" ||
          /closing|closed/i.test(error.message))
      ) {
        database = undefined;
        const fresh = await open();
        return options
          ? fresh.transaction([STORE], mode, options)
          : fresh.transaction([STORE], mode);
      }
      throw error;
    }
  }

  async function readWrite<T>(
    run: (
      store: IDBObjectStore,
      done: (value: T) => void,
      fail: (error: unknown) => void,
    ) => void,
  ): Promise<T> {
    const tx = await openTransaction("readwrite", {
      durability: "strict",
    });
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let result!: T;
      const store = tx.objectStore(STORE);
      tx.oncomplete = () => {
        if (!settled) {
          settled = true;
          resolve(result);
        }
      };
      tx.onabort = () => {
        if (!settled) {
          settled = true;
          reject(tx.error ?? new Error("Thread-title sync write aborted"));
        }
      };
      tx.onerror = () => {
        if (!settled) {
          settled = true;
          reject(tx.error ?? new Error("Thread-title sync write failed"));
        }
      };
      try {
        run(
          store,
          (value) => {
            result = value;
          },
          (error) => {
            if (!settled) {
              settled = true;
              try {
                tx.abort();
              } catch {}
              reject(error);
            }
          },
        );
      } catch (error) {
        if (!settled) {
          settled = true;
          try {
            tx.abort();
          } catch {}
          reject(error);
        }
      }
    });
  }

  return {
    async loadAll() {
      const tx = await openTransaction("readonly");
      return new Promise<readonly StoredThreadTitleSyncRecord[]>(
        (resolve, reject) => {
          const req = tx
            .objectStore(STORE)
            .index("scope")
            .getAll(IDBKeyRange.only(scope));
          tx.oncomplete = () => {
            const parsed: StoredThreadTitleSyncRecord[] = [];
            for (const row of req.result ?? []) {
              const valid = parseStoredThreadTitleSyncRecord(row, scope);
              if (valid) parsed.push(valid);
            }
            resolve(freezeArray(parsed));
          };
          tx.onabort = () =>
            reject(tx.error ?? new Error("Thread-title sync read aborted"));
          tx.onerror = () =>
            reject(tx.error ?? new Error("Thread-title sync read failed"));
        },
      );
    },
    async get(messageId) {
      const tx = await openTransaction("readonly");
      return new Promise<StoredThreadTitleSyncRecord | undefined>(
        (resolve, reject) => {
          const req = tx.objectStore(STORE).get([scope, messageId]);
          tx.oncomplete = () =>
            resolve(parseStoredThreadTitleSyncRecord(req.result, scope));
          tx.onabort = () =>
            reject(tx.error ?? new Error("Thread-title sync read aborted"));
          tx.onerror = () =>
            reject(tx.error ?? new Error("Thread-title sync read failed"));
        },
      );
    },
    saveLocalChoice(input) {
      if (relayPartition(input.origin, input.viewer) !== scope)
        return Promise.reject(
          new Error("Thread-title choice partition mismatch"),
        );
      return readWrite<StoredThreadTitleSyncRecord>((store, done, fail) => {
        const req = store.get([scope, input.messageId]);
        req.onsuccess = () => {
          const metaReq = store.get([scope, META_MESSAGE_ID]);
          metaReq.onsuccess = () => {
            const floorReq = store.get([scope, editFloorKey(input.messageId)]);
            floorReq.onsuccess = () => {
              try {
                const activeEpoch = input.resolvePartitionEpoch
                  ? input.resolvePartitionEpoch()
                  : input.partitionEpoch;
                const existing = parseStoredThreadTitleSyncRecord(
                  req.result,
                  scope,
                );
                const meta = parseScopeMetaRow(metaReq.result, scope);
                const floor = parseEditFloorRow(
                  floorReq.result,
                  scope,
                  input.messageId,
                );
                const knownOwnEditIds = mergeKnownOwnEditIds(
                  input.knownOwnEditIds,
                  ...(floor?.titleEditIds ?? []),
                );
                const { floor: nextFloor, decisionSeq } = advanceEditFloor(
                  floor,
                  {
                    bumpDecisionSeq: true,
                    partitionEpoch:
                      activeEpoch ??
                      existing?.partitionEpoch ??
                      floor?.partitionEpoch,
                    now: input.now,
                  },
                );
                const record = nextLocalChoiceRecord(
                  existing,
                  {
                    ...input,
                    ...(knownOwnEditIds ? { knownOwnEditIds } : {}),
                    ...(decisionSeq !== undefined ? { decisionSeq } : {}),
                    ...(activeEpoch !== undefined
                      ? { partitionEpoch: activeEpoch }
                      : {}),
                  },
                  meta,
                );
                const row: DbRow = { ...record, scope };
                store.put(row);
                const floorRow: EditFloorRow = {
                  ...nextFloor,
                  scope,
                  messageId: editFloorKey(input.messageId),
                };
                store.put(floorRow);
                done(record);
              } catch (error) {
                fail(error);
              }
            };
          };
        };
      });
    },
    recordPrePublish(input) {
      return readWrite<
        | {
            superseded: true;
            alreadyClaimed?: boolean;
            bodyEditRaced?: boolean;
            current?: StoredThreadTitleSyncRecord | undefined;
          }
        | { superseded: false; record: StoredThreadTitleSyncRecord }
      >((store, done, fail) => {
        const req = store.get([scope, input.messageId]);
        req.onsuccess = () => {
          const floorReq = store.get([scope, editFloorKey(input.messageId)]);
          floorReq.onsuccess = () => {
            try {
              const current = parseStoredThreadTitleSyncRecord(
                req.result,
                scope,
              );
              const floor = parseEditFloorRow(
                floorReq.result,
                scope,
                input.messageId,
              );
              if (
                input.expectedBodyEditRevision !== undefined &&
                (floor?.bodyEditRevision ?? 0) !==
                  input.expectedBodyEditRevision
              ) {
                done({ superseded: true, bodyEditRaced: true, current });
                return;
              }
              const outcome = applyPrePublish(current, input);
              if (!outcome.superseded) {
                const row: DbRow = { ...outcome.record, scope };
                store.put(row);
                const { floor: nextFloor } = advanceEditFloor(floor, {
                  lastCreatedAt: input.createdAt,
                  lastTitleCreatedAt: input.createdAt,
                  addTitleEditId: input.editId,
                  partitionEpoch:
                    outcome.record.partitionEpoch ?? floor?.partitionEpoch,
                  now: input.now,
                });
                const floorRow: EditFloorRow = {
                  ...nextFloor,
                  scope,
                  messageId: editFloorKey(input.messageId),
                };
                store.put(floorRow);
              }
              done(outcome);
            } catch (error) {
              fail(error);
            }
          };
        };
      });
    },
    recordTransition(input) {
      return readWrite<StoredThreadTitleSyncRecord | undefined>(
        (store, done, fail) => {
          const req = store.get([scope, input.messageId]);
          req.onsuccess = () => {
            try {
              const current = parseStoredThreadTitleSyncRecord(
                req.result,
                scope,
              );
              const outcome = applyTransition(current, input);
              if (outcome.changed && outcome.record) {
                const saved = outcome.record;
                const row: DbRow = { ...saved, scope };
                store.put(row);
                const finish = () => {
                  if (!isEvictableSettled(saved)) {
                    done(saved);
                    return;
                  }
                  const countReq = store
                    .index("scope")
                    .count(IDBKeyRange.only(scope));
                  countReq.onsuccess = () => {
                    if (countReq.result <= MAX_SETTLED_RECORDS) {
                      done(saved);
                      return;
                    }
                    const allReq = store
                      .index("scope")
                      .getAll(IDBKeyRange.only(scope));
                    allReq.onsuccess = () => {
                      const parsed: StoredThreadTitleSyncRecord[] = [];
                      let meta: ScopeFloors | undefined;
                      for (const item of allReq.result ?? []) {
                        const maybeMeta = parseScopeMetaRow(item, scope);
                        if (maybeMeta) {
                          meta = maybeMeta;
                          continue;
                        }
                        const valid = parseStoredThreadTitleSyncRecord(
                          item,
                          scope,
                        );
                        if (valid) parsed.push(valid);
                      }
                      const evictIds = selectSettledEvictions(
                        parsed,
                        saved.messageId,
                      );
                      if (evictIds.length) {
                        const evictedSet = new Set(evictIds);
                        let revisionFloor = meta?.revisionFloor ?? 0;
                        let versionFloor = meta?.versionFloor ?? 0;
                        for (const candidate of parsed) {
                          if (!evictedSet.has(candidate.messageId)) continue;
                          if (candidate.revision > revisionFloor)
                            revisionFloor = candidate.revision;
                          const version = candidate.version ?? 1;
                          if (version > versionFloor) versionFloor = version;
                        }
                        const metaEpoch =
                          saved.partitionEpoch ?? meta?.partitionEpoch;
                        const metaRow: ScopeMetaRow = {
                          scope,
                          messageId: META_MESSAGE_ID,
                          revisionFloor,
                          versionFloor,
                          ...(metaEpoch !== undefined
                            ? { partitionEpoch: metaEpoch }
                            : {}),
                        };
                        store.put(metaRow);
                        for (const evictId of evictIds) {
                          store.delete([scope, evictId]);
                        }
                      }
                      done(saved);
                    };
                  };
                };
                if (input.confirmedEditCreatedAt !== undefined) {
                  const floorReq = store.get([
                    scope,
                    editFloorKey(input.messageId),
                  ]);
                  floorReq.onsuccess = () => {
                    try {
                      const floor = parseEditFloorRow(
                        floorReq.result,
                        scope,
                        input.messageId,
                      );
                      const { floor: nextFloor } = advanceEditFloor(floor, {
                        lastCreatedAt: input.confirmedEditCreatedAt,
                        lastTitleCreatedAt: input.confirmedEditCreatedAt,
                        partitionEpoch:
                          saved.partitionEpoch ?? floor?.partitionEpoch,
                        now: input.now,
                      });
                      const floorRow: EditFloorRow = {
                        ...nextFloor,
                        scope,
                        messageId: editFloorKey(input.messageId),
                      };
                      store.put(floorRow);
                      finish();
                    } catch (error) {
                      fail(error);
                    }
                  };
                  return;
                }
                finish();
                return;
              }
              done(outcome.record);
            } catch (error) {
              fail(error);
            }
          };
        },
      );
    },
    updateUncertainEdit(input) {
      return readWrite<StoredThreadTitleSyncRecord | undefined>(
        (store, done, fail) => {
          const req = store.get([scope, input.messageId]);
          req.onsuccess = () => {
            try {
              const current = parseStoredThreadTitleSyncRecord(
                req.result,
                scope,
              );
              const outcome = applyUncertainEditUpdate(current, input);
              if (outcome.changed && outcome.record) {
                const row: DbRow = { ...outcome.record, scope };
                store.put(row);
              }
              done(outcome.record);
            } catch (error) {
              fail(error);
            }
          };
        },
      );
    },
    pruneUncertainEdits(input) {
      return readWrite<StoredThreadTitleSyncRecord | undefined>(
        (store, done, fail) => {
          const req = store.get([scope, input.messageId]);
          req.onsuccess = () => {
            try {
              const current = parseStoredThreadTitleSyncRecord(
                req.result,
                scope,
              );
              if (!current) {
                done(undefined);
                return;
              }
              const uncertainEdits = mergeUncertain(
                current.uncertainEdits,
                undefined,
                input.editIds,
              );
              const uncertainChanged =
                (uncertainEdits?.length ?? 0) !==
                (current.uncertainEdits?.length ?? 0);
              const confirmedEditCreatedAt = maxTimestamp(
                current.confirmedEditCreatedAt,
                input.confirmedEditCreatedAt,
              );
              const confirmedAtChanged =
                confirmedEditCreatedAt !== current.confirmedEditCreatedAt;
              if (!uncertainChanged && !confirmedAtChanged) {
                done(current);
                return;
              }
              const knownOwnEditIds = mergeKnownOwnEditIds(
                current.knownOwnEditIds,
                ...(current.uncertainEdits?.map((entry) => entry.editId) ?? []),
              );
              const { uncertainEdits: _old, ...base } = current;
              const next: StoredThreadTitleSyncRecord = Object.freeze({
                ...base,
                version: (current.version ?? 0) + 1,
                ...(confirmedEditCreatedAt !== undefined
                  ? { confirmedEditCreatedAt }
                  : {}),
                ...(uncertainEdits ? { uncertainEdits } : {}),
                ...(knownOwnEditIds ? { knownOwnEditIds } : {}),
              });
              const row: DbRow = { ...next, scope };
              store.put(row);
              done(next);
            } catch (error) {
              fail(error);
            }
          };
        },
      );
    },
    supersedePending(input) {
      return readWrite<StoredThreadTitleSyncRecord | undefined>(
        (store, done, fail) => {
          const req = store.get([scope, input.messageId]);
          req.onsuccess = () => {
            try {
              const current = parseStoredThreadTitleSyncRecord(
                req.result,
                scope,
              );
              const outcome = applySupersedePending(current, input);
              if (outcome.changed && outcome.record) {
                const row: DbRow = { ...outcome.record, scope };
                store.put(row);
              }
              done(outcome.record);
            } catch (error) {
              fail(error);
            }
          };
        },
      );
    },
    async purgeInvalidEpoch(activeEpoch) {
      return readWrite<boolean>((store, done, fail) => {
        const req = store.index("scope").getAll(IDBKeyRange.only(scope));
        req.onsuccess = () => {
          try {
            const allRows = req.result ?? [];
            const scopedRows: Array<{
              messageId: string;
              partitionEpoch?: string | undefined;
            }> = [];
            for (const raw of allRows) {
              const item = raw as {
                messageId?: unknown;
                partitionEpoch?: unknown;
              };
              const messageId =
                typeof item?.messageId === "string"
                  ? item.messageId
                  : undefined;
              if (!messageId) continue;
              const rowEpoch =
                typeof item.partitionEpoch === "string" &&
                item.partitionEpoch.length
                  ? item.partitionEpoch
                  : undefined;
              scopedRows.push({ messageId, partitionEpoch: rowEpoch });
            }
            if (!scopedRows.length) {
              done(false);
              return;
            }
            const epochRead: ThreadTitleSyncEpochRead =
              typeof activeEpoch === "function" ? activeEpoch() : activeEpoch;
            if (epochRead.status === "unreadable") {
              fail(
                new Error(
                  "Could not verify local thread-title storage marker; local storage is unavailable",
                ),
              );
              return;
            }
            const expectedEpoch =
              epochRead.status === "present" ? epochRead.epoch : undefined;
            let purged = false;
            for (const row of scopedRows) {
              if (!expectedEpoch || row.partitionEpoch !== expectedEpoch) {
                store.delete([scope, row.messageId]);
                purged = true;
              }
            }
            done(purged);
          } catch (error) {
            fail(error);
          }
        };
      });
    },
    async readEditFloor(messageId) {
      const tx = await openTransaction("readonly");
      return new Promise<ThreadTitleSyncEditFloor | undefined>(
        (resolve, reject) => {
          const req = tx
            .objectStore(STORE)
            .get([scope, editFloorKey(messageId)]);
          tx.oncomplete = () =>
            resolve(parseEditFloorRow(req.result, scope, messageId));
          tx.onabort = () =>
            reject(tx.error ?? new Error("Thread-title sync read aborted"));
          tx.onerror = () =>
            reject(tx.error ?? new Error("Thread-title sync read failed"));
        },
      );
    },
    allocateEditTimestamp(input) {
      return readWrite<ThreadTitleSyncAllocateTimestampResult>(
        (store, done, fail) => {
          const floorReq = store.get([scope, editFloorKey(input.messageId)]);
          floorReq.onsuccess = () => {
            const recordReq = store.get([scope, input.messageId]);
            recordReq.onsuccess = () => {
              try {
                const existing = parseEditFloorRow(
                  floorReq.result,
                  scope,
                  input.messageId,
                );
                const record = parseStoredThreadTitleSyncRecord(
                  recordReq.result,
                  scope,
                );
                const allocation = computeEditFloorAllocation(
                  existing,
                  record,
                  input,
                );
                if (allocation.ok) {
                  const keepKey = editFloorKey(input.messageId);
                  const floorRow: EditFloorRow = {
                    ...allocation.nextFloor,
                    scope,
                    messageId: keepKey,
                  };
                  store.put(floorRow);
                  const countReq = store
                    .index("scope")
                    .count(IDBKeyRange.only(scope));
                  countReq.onsuccess = () => {
                    if (
                      countReq.result <=
                      MAX_SETTLED_RECORDS + MAX_EDIT_FLOOR_ROWS
                    ) {
                      done(allocation.result);
                      return;
                    }
                    const allReq = store
                      .index("scope")
                      .getAll(IDBKeyRange.only(scope));
                    allReq.onsuccess = () => {
                      const floors: Array<{
                        key: string;
                        updatedAt: number;
                      }> = [];
                      for (const item of allReq.result ?? []) {
                        const row = item as {
                          messageId?: unknown;
                          updatedAt?: unknown;
                        };
                        if (
                          typeof row?.messageId === "string" &&
                          isEditFloorKey(row.messageId) &&
                          row.messageId !== keepKey
                        ) {
                          floors.push({
                            key: row.messageId,
                            updatedAt:
                              typeof row.updatedAt === "number"
                                ? row.updatedAt
                                : 0,
                          });
                        }
                      }
                      const excess = floors.length - (MAX_EDIT_FLOOR_ROWS - 1);
                      if (excess > 0) {
                        floors.sort(
                          (a, b) =>
                            a.updatedAt - b.updatedAt ||
                            a.key.localeCompare(b.key),
                        );
                        for (const victim of floors.slice(0, excess)) {
                          store.delete([scope, victim.key]);
                        }
                      }
                      done(allocation.result);
                    };
                  };
                  return;
                }
                done(allocation.result);
              } catch (error) {
                fail(error);
              }
            };
          };
        },
      );
    },
    recordBodyAdmission(input) {
      return readWrite<ThreadTitleSyncBodyAdmissionResult>(
        (store, done, fail) => {
          const floorReq = store.get([scope, editFloorKey(input.messageId)]);
          floorReq.onsuccess = () => {
            const recordReq = store.get([scope, input.messageId]);
            recordReq.onsuccess = () => {
              try {
                const existing = parseEditFloorRow(
                  floorReq.result,
                  scope,
                  input.messageId,
                );
                const record = parseStoredThreadTitleSyncRecord(
                  recordReq.result,
                  scope,
                );
                const admission = computeBodyAdmission(existing, record, input);
                if (!admission.nextFloor) {
                  done(admission.result);
                  return;
                }
                const keepKey = editFloorKey(input.messageId);
                const floorRow: EditFloorRow = {
                  ...admission.nextFloor,
                  scope,
                  messageId: keepKey,
                };
                store.put(floorRow);
                const countReq = store
                  .index("scope")
                  .count(IDBKeyRange.only(scope));
                countReq.onsuccess = () => {
                  if (
                    countReq.result <=
                    MAX_SETTLED_RECORDS + MAX_EDIT_FLOOR_ROWS
                  ) {
                    done(admission.result);
                    return;
                  }
                  const allReq = store
                    .index("scope")
                    .getAll(IDBKeyRange.only(scope));
                  allReq.onsuccess = () => {
                    const floors: Array<{
                      key: string;
                      updatedAt: number;
                    }> = [];
                    for (const item of allReq.result ?? []) {
                      const row = item as {
                        messageId?: unknown;
                        updatedAt?: unknown;
                      };
                      if (
                        typeof row?.messageId === "string" &&
                        isEditFloorKey(row.messageId) &&
                        row.messageId !== keepKey
                      ) {
                        floors.push({
                          key: row.messageId,
                          updatedAt:
                            typeof row.updatedAt === "number"
                              ? row.updatedAt
                              : 0,
                        });
                      }
                    }
                    const excess = floors.length - (MAX_EDIT_FLOOR_ROWS - 1);
                    if (excess > 0) {
                      floors.sort(
                        (a, b) =>
                          a.updatedAt - b.updatedAt ||
                          a.key.localeCompare(b.key),
                      );
                      for (const victim of floors.slice(0, excess)) {
                        store.delete([scope, victim.key]);
                      }
                    }
                    done(admission.result);
                  };
                };
              } catch (error) {
                fail(error);
              }
            };
          };
        },
      );
    },
    recordLocalTitleEditId(messageId, editId, nowMs, options) {
      if (!HEX64.test(editId)) return Promise.resolve();
      return readWrite<void>((store, done, fail) => {
        const floorReq = store.get([scope, editFloorKey(messageId)]);
        floorReq.onsuccess = () => {
          try {
            const existing = parseEditFloorRow(
              floorReq.result,
              scope,
              messageId,
            );
            const activeEpoch = options?.resolvePartitionEpoch
              ? options.resolvePartitionEpoch()
              : (options?.partitionEpoch ?? existing?.partitionEpoch);
            const { floor: nextFloor } = advanceEditFloor(existing, {
              lastTitleCreatedAt: options?.createdAt,
              addLocalTitleDecisionEditId: editId,
              partitionEpoch: activeEpoch,
              now: nowMs,
            });
            const floorRow: EditFloorRow = {
              ...nextFloor,
              scope,
              messageId: editFloorKey(messageId),
            };
            store.put(floorRow);
            done(undefined);
          } catch (error) {
            fail(error);
          }
        };
      });
    },
    async readLocalPendingOutbox(originalId) {
      return (await readLocalOutboxStateForScope(scope, originalId)).pending;
    },
    readLocalOutboxState(originalId) {
      return readLocalOutboxStateForScope(scope, originalId);
    },
  };
}

export function createMemoryThreadTitleSyncStorage(
  scope: string,
  localPendingOutbox?: (
    originalId: string,
  ) => readonly EventData[] | Promise<readonly EventData[]>,
  localOutboxState?: (
    originalId: string,
  ) =>
    | ThreadTitleSyncLocalOutboxState
    | Promise<ThreadTitleSyncLocalOutboxState>,
): ThreadTitleSyncStorage {
  const rows = new Map<string, StoredThreadTitleSyncRecord>();
  const editFloors = new Map<string, ThreadTitleSyncEditFloor>();
  let meta: ScopeFloors | undefined;
  return {
    async loadAll() {
      return freezeArray([...rows.values()]);
    },
    async get(messageId) {
      return rows.get(messageId);
    },
    async saveLocalChoice(input) {
      if (relayPartition(input.origin, input.viewer) !== scope)
        throw new Error("Thread-title choice partition mismatch");
      const activeEpoch = input.resolvePartitionEpoch
        ? input.resolvePartitionEpoch()
        : input.partitionEpoch;
      const existing = rows.get(input.messageId);
      const floor = editFloors.get(input.messageId);
      const knownOwnEditIds = mergeKnownOwnEditIds(
        input.knownOwnEditIds,
        ...(floor?.titleEditIds ?? []),
      );
      const { floor: nextFloor, decisionSeq } = advanceEditFloor(floor, {
        bumpDecisionSeq: true,
        partitionEpoch:
          activeEpoch ?? existing?.partitionEpoch ?? floor?.partitionEpoch,
        now: input.now,
      });
      const record = nextLocalChoiceRecord(
        existing,
        {
          ...input,
          ...(knownOwnEditIds ? { knownOwnEditIds } : {}),
          ...(decisionSeq !== undefined ? { decisionSeq } : {}),
          ...(activeEpoch !== undefined ? { partitionEpoch: activeEpoch } : {}),
        },
        meta,
      );
      rows.set(input.messageId, record);
      editFloors.set(input.messageId, nextFloor);
      return record;
    },
    async recordPrePublish(input) {
      const floor = editFloors.get(input.messageId);
      if (
        input.expectedBodyEditRevision !== undefined &&
        (floor?.bodyEditRevision ?? 0) !== input.expectedBodyEditRevision
      ) {
        return {
          superseded: true,
          bodyEditRaced: true,
          current: rows.get(input.messageId),
        };
      }
      const outcome = applyPrePublish(rows.get(input.messageId), input);
      if (!outcome.superseded) {
        rows.set(input.messageId, outcome.record);
        const { floor: nextFloor } = advanceEditFloor(floor, {
          lastCreatedAt: input.createdAt,
          lastTitleCreatedAt: input.createdAt,
          addTitleEditId: input.editId,
          partitionEpoch:
            outcome.record.partitionEpoch ?? floor?.partitionEpoch,
          now: input.now,
        });
        editFloors.set(input.messageId, nextFloor);
      }
      return outcome;
    },
    async recordTransition(input) {
      const outcome = applyTransition(rows.get(input.messageId), input);
      if (outcome.changed && outcome.record) {
        rows.set(input.messageId, outcome.record);
        if (input.confirmedEditCreatedAt !== undefined) {
          const existingFloor = editFloors.get(input.messageId);
          const { floor: nextFloor } = advanceEditFloor(existingFloor, {
            lastCreatedAt: input.confirmedEditCreatedAt,
            lastTitleCreatedAt: input.confirmedEditCreatedAt,
            partitionEpoch:
              outcome.record.partitionEpoch ?? existingFloor?.partitionEpoch,
            now: input.now,
          });
          editFloors.set(input.messageId, nextFloor);
        }
        if (
          isEvictableSettled(outcome.record) &&
          rows.size > MAX_SETTLED_RECORDS
        ) {
          const snapshot = [...rows.values()];
          const evictIds = selectSettledEvictions(
            snapshot,
            outcome.record.messageId,
          );
          if (evictIds.length) {
            const evictedSet = new Set(evictIds);
            let revisionFloor = meta?.revisionFloor ?? 0;
            let versionFloor = meta?.versionFloor ?? 0;
            for (const candidate of snapshot) {
              if (!evictedSet.has(candidate.messageId)) continue;
              if (candidate.revision > revisionFloor)
                revisionFloor = candidate.revision;
              const version = candidate.version ?? 1;
              if (version > versionFloor) versionFloor = version;
            }
            const metaEpoch =
              outcome.record.partitionEpoch ?? meta?.partitionEpoch;
            meta = Object.freeze({
              revisionFloor,
              versionFloor,
              ...(metaEpoch !== undefined ? { partitionEpoch: metaEpoch } : {}),
            });
            for (const evictId of evictIds) {
              rows.delete(evictId);
            }
          }
        }
      }
      return outcome.record;
    },
    async updateUncertainEdit(input) {
      const outcome = applyUncertainEditUpdate(
        rows.get(input.messageId),
        input,
      );
      if (outcome.changed && outcome.record)
        rows.set(input.messageId, outcome.record);
      return outcome.record;
    },
    async pruneUncertainEdits(input) {
      const current = rows.get(input.messageId);
      if (!current) return undefined;
      const uncertainEdits = mergeUncertain(
        current.uncertainEdits,
        undefined,
        input.editIds,
      );
      const uncertainChanged =
        (uncertainEdits?.length ?? 0) !== (current.uncertainEdits?.length ?? 0);
      const confirmedEditCreatedAt = maxTimestamp(
        current.confirmedEditCreatedAt,
        input.confirmedEditCreatedAt,
      );
      const confirmedAtChanged =
        confirmedEditCreatedAt !== current.confirmedEditCreatedAt;
      if (!uncertainChanged && !confirmedAtChanged) return current;
      const knownOwnEditIds = mergeKnownOwnEditIds(
        current.knownOwnEditIds,
        ...(current.uncertainEdits?.map((entry) => entry.editId) ?? []),
      );
      const { uncertainEdits: _old, ...base } = current;
      const next: StoredThreadTitleSyncRecord = Object.freeze({
        ...base,
        version: (current.version ?? 0) + 1,
        ...(confirmedEditCreatedAt !== undefined
          ? { confirmedEditCreatedAt }
          : {}),
        ...(uncertainEdits ? { uncertainEdits } : {}),
        ...(knownOwnEditIds ? { knownOwnEditIds } : {}),
      });
      rows.set(input.messageId, next);
      return next;
    },
    async supersedePending(input) {
      const outcome = applySupersedePending(rows.get(input.messageId), input);
      if (outcome.changed && outcome.record)
        rows.set(input.messageId, outcome.record);
      return outcome.record;
    },
    async purgeInvalidEpoch(activeEpoch) {
      if (!rows.size && !meta && !editFloors.size) return false;
      const epochRead: ThreadTitleSyncEpochRead =
        typeof activeEpoch === "function" ? activeEpoch() : activeEpoch;
      if (epochRead.status === "unreadable") {
        throw new Error(
          "Could not verify local thread-title storage marker; local storage is unavailable",
        );
      }
      const expectedEpoch =
        epochRead.status === "present" ? epochRead.epoch : undefined;
      let purged = false;
      for (const [messageId, record] of [...rows.entries()]) {
        if (!expectedEpoch || record.partitionEpoch !== expectedEpoch) {
          rows.delete(messageId);
          purged = true;
        }
      }
      for (const [messageId, floor] of [...editFloors.entries()]) {
        if (!expectedEpoch || floor.partitionEpoch !== expectedEpoch) {
          editFloors.delete(messageId);
          purged = true;
        }
      }
      if (meta && (!expectedEpoch || meta.partitionEpoch !== expectedEpoch)) {
        meta = undefined;
        purged = true;
      }
      return purged;
    },
    async readEditFloor(messageId) {
      return editFloors.get(messageId);
    },
    async allocateEditTimestamp(input) {
      const allocation = computeEditFloorAllocation(
        editFloors.get(input.messageId),
        rows.get(input.messageId),
        input,
      );
      if (allocation.ok) {
        editFloors.set(input.messageId, allocation.nextFloor);
        if (editFloors.size > MAX_EDIT_FLOOR_ROWS) {
          const candidates = [...editFloors.entries()]
            .filter(([id]) => id !== input.messageId)
            .sort(
              (a, b) =>
                a[1].updatedAt - b[1].updatedAt || a[0].localeCompare(b[0]),
            );
          const excess = editFloors.size - MAX_EDIT_FLOOR_ROWS;
          for (const [victimId] of candidates.slice(0, excess)) {
            editFloors.delete(victimId);
          }
        }
      }
      return allocation.result;
    },
    async recordBodyAdmission(input) {
      const admission = computeBodyAdmission(
        editFloors.get(input.messageId),
        rows.get(input.messageId),
        input,
      );
      if (admission.nextFloor) {
        editFloors.set(input.messageId, admission.nextFloor);
        if (editFloors.size > MAX_EDIT_FLOOR_ROWS) {
          const candidates = [...editFloors.entries()]
            .filter(([id]) => id !== input.messageId)
            .sort(
              (a, b) =>
                a[1].updatedAt - b[1].updatedAt || a[0].localeCompare(b[0]),
            );
          const excess = editFloors.size - MAX_EDIT_FLOOR_ROWS;
          for (const [victimId] of candidates.slice(0, excess)) {
            editFloors.delete(victimId);
          }
        }
      }
      return admission.result;
    },
    async recordLocalTitleEditId(messageId, editId, nowMs, options) {
      if (!HEX64.test(editId)) return;
      const existing = editFloors.get(messageId);
      const activeEpoch = options?.resolvePartitionEpoch
        ? options.resolvePartitionEpoch()
        : (options?.partitionEpoch ?? existing?.partitionEpoch);
      const { floor: nextFloor } = advanceEditFloor(existing, {
        lastTitleCreatedAt: options?.createdAt,
        addLocalTitleDecisionEditId: editId,
        partitionEpoch: activeEpoch,
        now: nowMs,
      });
      editFloors.set(messageId, nextFloor);
    },
    ...(localPendingOutbox
      ? { readLocalPendingOutbox: async (id) => localPendingOutbox(id) }
      : {}),
    ...(localOutboxState
      ? { readLocalOutboxState: async (id) => localOutboxState(id) }
      : {}),
  };
}
