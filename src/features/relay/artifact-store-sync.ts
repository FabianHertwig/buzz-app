import type { Context } from "@deepseek-ai/cordis";
import type {
  ArtifactStorageService,
  OpenArtifactCollection,
} from "../artifact-storage/service";
import { hasEventProof } from "./events";
import type { RelaySession } from "./session";
import {
  type ArtifactFullCaptureProgress,
  reconcileArtifactDelta,
  reconcileArtifactCurrent,
} from "./artifact-reconcile";
import {
  ArtifactIncrementalError,
  ARTIFACT_INCREMENTAL_LIMITS,
} from "./artifact-incremental-reader";
import { transportPartition } from "./partition";
import { RECOVERY_DELAYS_MS } from "./recovery";

const REPAIR_MS = 60_000;
const SHORT_RETRY_COUNT = 3;
// A relay access change can reject every collection's checkpoint at once.
const FULL_CAPTURE_INTERVAL_MS = 10 * REPAIR_MS;
const RECENT_COLLECTION_LIMIT = 256;
type Recovery = {
  rejectedCheckpoint?: string | undefined;
  completedAt?: number;
};
type Group = {
  key: string;
  scope: string;
  entries: Set<OpenArtifactCollection>;
  lifetime: AbortController;
  recovery: Recovery;
  retireUnlessCapturing(): void;
  request(): void;
  wake(): void;
};

/** The existing session supplies live traffic. Web Locks transfer sync work between windows. */
export function provideArtifactStoreSync(
  ctx: Context,
  storage: ArtifactStorageService,
) {
  const groups = new Map<string, Group>();
  // Retain reset decisions when a plugin only opens a handle for one operation.
  const recentRecovery = new Map<string, Recovery>();
  const waiting = new Set<Group>();
  let fullCaptureRunning = false;
  const nextFullCapture = () => waiting.values().next().value;
  const wakeNextCapture = () => {
    if (!fullCaptureRunning) nextFullCapture()?.wake();
  };
  const leaveQueue = (group: Group) => {
    const wasNext = nextFullCapture() === group;
    waiting.delete(group);
    if (wasNext) wakeNextCapture();
  };
  const retire = (group: Group) => {
    leaveQueue(group);
    if (groups.get(group.key) === group) {
      groups.delete(group.key);
      const { rejectedCheckpoint, completedAt } = group.recovery;
      if (
        rejectedCheckpoint !== undefined ||
        (completedAt !== undefined &&
          Date.now() - completedAt < FULL_CAPTURE_INTERVAL_MS)
      ) {
        recentRecovery.set(group.key, group.recovery);
        if (recentRecovery.size > RECENT_COLLECTION_LIMIT) {
          const oldest = recentRecovery.keys().next().value;
          if (oldest !== undefined) recentRecovery.delete(oldest);
        }
      }
    }
    group.lifetime.abort();
  };
  function ensureGroup(
    viewer: string,
    relay: string,
    owner: string,
    name: string,
  ) {
    const scope = transportPartition({ viewer, scope: relay, relayAuthor: "" });
    const key = JSON.stringify([viewer, relay, owner, name]);
    let group = groups.get(key);
    if (!group) {
      const lifetime = new AbortController();
      const owned: Group = {
        key,
        scope,
        entries: new Set(),
        lifetime,
        recovery: recentRecovery.get(key) ?? {},
        retireUnlessCapturing: () => retire(owned),
        request: () => {},
        wake: () => {},
      };
      recentRecovery.delete(key);
      group = owned;
      groups.set(key, group);
      if (typeof navigator !== "undefined" && navigator.locks) {
        void navigator.locks
          .request(
            `buzz-artifact-sync:${key}`,
            { mode: "exclusive", signal: lifetime.signal },
            () => own(owned, viewer, relay),
          )
          .catch((error) => {
            if (!lifetime.signal.aborted)
              console.error("Artifact sync ownership fails", error);
          });
      }
    }
    return group;
  }
  const stopOpen = storage.onOpen((entry) => {
    const group = ensureGroup(
      entry.viewer,
      entry.relay,
      entry.owner,
      entry.definition.name,
    );
    group.entries.add(entry);
    group.wake();
    entry.signal.addEventListener(
      "abort",
      () => {
        group.entries.delete(entry);
        if (!group.entries.size) {
          leaveQueue(group);
          group.retireUnlessCapturing();
        }
      },
      { once: true },
    );
  });
  const refreshScope = () => {
    const { viewer, origin } = ctx.relay.snapshot();
    const scope =
      viewer && origin
        ? transportPartition({ viewer, scope: origin, relayAuthor: "" })
        : undefined;
    if (scope === undefined) return;
    for (const [key, group] of groups)
      if (group.scope !== scope) {
        group.lifetime.abort();
        groups.delete(key);
        leaveQueue(group);
      }
  };
  const stopScope = ctx.relay.subscribe(refreshScope);
  refreshScope();
  async function own(group: Group, viewer: string, relay: string) {
    let session: RelaySession | undefined;
    let stopSession = () => {};
    let stopLive = () => {};
    let stopWrites = () => {};
    let connected = false;
    let running: Promise<void> | undefined;
    let requested = true;
    const dirty = new Set<string>();
    let retry = 0;
    let notBefore = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let batch: AbortController | undefined;
    let capturing = false;
    let captureEntry: OpenArtifactCollection | undefined;
    let fullCapture: ArtifactFullCaptureProgress = {};
    let deferredUntil = 0;
    const admitFullCapture = (rejected: boolean) => {
      if (!group.entries.size) return;
      const { completedAt } = group.recovery;
      if (
        rejected &&
        completedAt !== undefined &&
        Date.now() < completedAt + FULL_CAPTURE_INTERVAL_MS
      ) {
        deferredUntil = completedAt + FULL_CAPTURE_INTERVAL_MS;
        leaveQueue(group);
        return;
      }
      const next = nextFullCapture();
      if (fullCaptureRunning || (next && next !== group)) {
        waiting.add(group);
        return;
      }
      fullCaptureRunning = true;
      waiting.delete(group);
      return () => {
        fullCaptureRunning = false;
        wakeNextCapture();
      };
    };
    const canTryDelta = () =>
      Date.now() >= deferredUntil &&
      (!waiting.has(group) ||
        (!fullCaptureRunning && nextFullCapture() === group));
    const active = () => {
      const now = ctx.relay.snapshot();
      return (
        now.viewer === viewer &&
        now.origin === relay &&
        now.status === "ready" &&
        !now.cached &&
        now.session.live.snapshot().status === "connected"
      );
    };
    const request = () => {
      requested = true;
      pump();
    };
    const hint = (event: import("./events").EventData) => {
      if (
        event.kind === 45010 &&
        [...group.entries].some((entry) =>
          event.tags.some(
            ([key, value]) => key === "type" && value === entry.definition.type,
          ),
        )
      ) {
        const id = event.tags.find(([key]) => key === "d")?.[1];
        if (id && dirty.size < 1000) dirty.add(id);
        else requested = true;
        pump();
      } else if ([45011, 9005, 44100, 44101].includes(event.kind)) request();
    };
    const schedule = (delay: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        pump();
      }, delay);
    };
    function pump() {
      if (
        running ||
        !group.entries.size ||
        group.lifetime.signal.aborted ||
        !active() ||
        !session?.artifactIncremental ||
        (!requested && !dirty.size)
      )
        return;
      if (Date.now() < notBefore) {
        schedule(notBefore - Date.now());
        return;
      }
      if (!dirty.size && !canTryDelta()) {
        if (Date.now() < deferredUntil) schedule(deferredUntil - Date.now());
        return;
      }
      clearTimeout(timer);
      timer = undefined;
      const current = session;
      const reader = current.artifactIncremental;
      if (!reader) return;
      const entry = [...group.entries][0];
      if (!entry || entry.signal.aborted) return;
      const controller = new AbortController();
      batch = controller;
      const signal = AbortSignal.any([
        group.lifetime.signal,
        controller.signal,
      ]);
      const closeEntry = () => {
        if (!capturing) controller.abort(entry.signal.reason);
      };
      entry.signal.addEventListener("abort", closeEntry, { once: true });
      running = (async () => {
        try {
          if (requested && canTryDelta()) {
            requested = false;
            if (captureEntry !== entry) {
              captureEntry = entry;
              fullCapture = {};
            }
            let deferred = false;
            try {
              const result = await reconcileArtifactDelta(
                reader,
                entry.collection,
                entry.definition.type,
                signal,
                {
                  get reportFailure() {
                    return retry >= SHORT_RETRY_COUNT;
                  },
                  cursorRetryDelay() {
                    if (retry >= SHORT_RETRY_COUNT) return;
                    return RECOVERY_DELAYS_MS[retry++];
                  },
                  fullCapture,
                  recovery: {
                    state: group.recovery,
                    admit(rejected) {
                      const releaseTurn = admitFullCapture(rejected);
                      if (!releaseTurn) return;
                      capturing = true;
                      const releaseHandle = entry.retain();
                      return () => {
                        releaseHandle();
                        capturing = false;
                        releaseTurn();
                      };
                    },
                  },
                },
              );
              deferred = result === "deferred";
              requested ||= deferred;
              if (result === "full") group.recovery.completedAt = Date.now();
            } catch (error) {
              requested = true;
              throw error;
            } finally {
              if (!deferred) leaveQueue(group);
            }
          }
          const ids = [...dirty].slice(
            0,
            ARTIFACT_INCREMENTAL_LIMITS.currentRows,
          );
          if (ids.length && !entry.signal.aborted && !signal.aborted) {
            // The current read starts a new refresh generation.
            fullCapture.continuation = undefined;
            for (const id of ids) dirty.delete(id);
            try {
              await reconcileArtifactCurrent(
                reader,
                entry.collection,
                entry.definition.type,
                ids,
                signal,
                { reportFailure: retry >= SHORT_RETRY_COUNT },
              );
            } catch (error) {
              for (const id of ids) {
                if (dirty.size < 1000) dirty.add(id);
                else requested = true;
              }
              throw error;
            }
          }
          retry = 0;
          notBefore = 0;
        } catch (error) {
          if (
            error instanceof Error &&
            error.message === "Artifact collection version changed"
          ) {
            group.entries.delete(entry);
            if (!group.entries.size) {
              retire(group);
            } else {
              retry = 0;
              requested = true;
            }
          } else if (!signal.aborted) {
            leaveQueue(group);
            retry++;
            const permanent =
              error instanceof ArtifactIncrementalError &&
              [
                "incremental_limit",
                "incremental_invalid",
                "incremental_unsupported_scope",
              ].includes(error.code);
            const delay =
              !permanent && retry <= SHORT_RETRY_COUNT
                ? (RECOVERY_DELAYS_MS[retry - 1] ?? REPAIR_MS)
                : REPAIR_MS + Math.floor(Math.random() * 30_000);
            notBefore = Date.now() + delay;
            schedule(delay);
          }
        } finally {
          entry.signal.removeEventListener("abort", closeEntry);
        }
      })().finally(() => {
        running = undefined;
        batch = undefined;
        if (!group.entries.size) retire(group);
        else pump();
      });
    }
    group.request = request;
    group.wake = pump;
    group.retireUnlessCapturing = () => {
      if (!capturing) retire(group);
    };
    const repair = setInterval(request, REPAIR_MS);
    const update = () => {
      const now = ctx.relay.snapshot();
      const next =
        now.viewer === viewer && now.origin === relay ? now.session : undefined;
      const changed = next !== session;
      if (changed) {
        batch?.abort();
        stopSession();
        stopLive();
        stopWrites();
        session = next;
        if (next) {
          stopSession = next.live.subscribe(update);
          stopLive = next.subscribeLive(
            ({ events }) => {
              for (const event of events) if (hasEventProof(event)) hint(event);
            },
            { replay: true },
          );
          stopWrites =
            next.outbox?.observeSend((event) =>
              event.kind === 45010 ? () => hint(event) : undefined,
            ) ?? (() => {});
        }
      }
      const ready = active();
      if (!ready) {
        batch?.abort();
        fullCapture = {};
        requested = true;
        leaveQueue(group);
      } else if (!connected || changed) {
        fullCapture = {};
        retry = 0;
        notBefore = 0;
        request();
      }
      connected = ready;
    };
    const stopRelay = ctx.relay.subscribe(update);
    update();
    try {
      await new Promise<void>((resolve) => {
        if (group.lifetime.signal.aborted) resolve();
        else
          group.lifetime.signal.addEventListener("abort", () => resolve(), {
            once: true,
          });
      });
    } finally {
      batch?.abort();
      clearTimeout(timer);
      clearInterval(repair);
      stopRelay();
      stopSession();
      stopLive();
      stopWrites();
      group.request = () => {};
      group.wake = () => {};
      leaveQueue(group);
      await running;
    }
  }
  ctx.effect(() => () => {
    stopOpen();
    stopScope();
    for (const group of groups.values()) group.lifetime.abort();
    groups.clear();
    waiting.clear();
    recentRecovery.clear();
  });
}
