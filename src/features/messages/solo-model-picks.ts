import type { DraftPicks } from "./ComposerModels";
import {
  lockSoloModelPicks,
  writingSoloModelPicks,
} from "./solo-model-picks-lock";
export { lockSoloModelPicks } from "./solo-model-picks-lock";
import {
  publishModelPicks,
  subscribeModelPicks,
  transactModelPicks,
} from "./solo-model-picks-storage";

export const soloModelPicksKey = (channelId: string) =>
  `solo:model-picks:${channelId}`;

export function parseSoloModelPicks(
  revision: string | null | undefined,
): DraftPicks {
  let saved: unknown;
  try {
    saved = JSON.parse(revision ?? "null");
  } catch {
    return {};
  }
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
  return Object.fromEntries(
    Object.entries(saved).flatMap(([pubkey, pick]) => {
      if (
        !/^[0-9a-f]{64}$/.test(pubkey) ||
        !pick ||
        typeof pick !== "object" ||
        Array.isArray(pick)
      )
        return [];
      const record = pick as Record<string, unknown>;
      const model = typeof record.model === "string" ? record.model : undefined;
      const effort =
        typeof record.effort === "string" ? record.effort : undefined;
      const type = typeof record.type === "string" ? record.type : undefined;
      return model || effort
        ? [
            [
              pubkey,
              {
                ...(model ? { model } : {}),
                ...(effort ? { effort } : {}),
                ...(type ? { type } : {}),
              },
            ],
          ]
        : [];
    }),
  );
}

export function readSoloModelPicks(scope: string, key: string) {
  return transactModelPicks(scope, [key], (tx) => ({
    revision: tx.revision(key),
    version: tx.version(key),
  }));
}

export type SavedSoloModelPicks = Readonly<{
  revision: string | null;
  version: string;
}>;

// Confirmed reads outlive the composer that made them, so a remounted
// composer does not wait for IndexedDB again. Change notifications drop a
// scope's copies; each writer publishes before it releases the scope lock.
// While this window waits for or holds that lock, no copy is used.
const confirmed = new Map<
  string,
  {
    stop: () => void;
    picks: Map<string, SavedSoloModelPicks>;
  }
>();

function forgetScope(scope: string) {
  const saved = confirmed.get(scope);
  if (!saved) return;
  confirmed.delete(scope);
  saved.stop();
}

/**
 * Keeps a read that the caller confirmed: it was subscribed to the scope's
 * change notifications from before the read started until now, and none came.
 */
export function rememberSoloModelPicks(
  scope: string,
  key: string,
  saved: SavedSoloModelPicks,
) {
  let entry = confirmed.get(scope);
  if (!entry) {
    entry = {
      stop: subscribeModelPicks(scope, () => forgetScope(scope)),
      picks: new Map(),
    };
    confirmed.set(scope, entry);
  }
  entry.picks.set(key, { revision: saved.revision, version: saved.version });
}

/** The saved picks a composer can use without a read, if still current. */
export function confirmedSoloModelPicks(
  scope: string,
  key: string,
): SavedSoloModelPicks | undefined {
  if (writingSoloModelPicks(scope)) return undefined;
  return confirmed.get(scope)?.picks.get(key);
}

/** A failed read leaves no copy: the next mount must read before Send. */
export function dropSoloModelPicks(scope: string, key: string) {
  confirmed.get(scope)?.picks.delete(key);
}

/** Tests replace saved storage without change notifications. */
export function forgetSoloModelPicks() {
  for (const scope of [...confirmed.keys()]) forgetScope(scope);
}

export function updateSoloModelPicks(
  scope: string,
  key: string,
  edits: ReadonlyMap<string, DraftPicks[string] | undefined>,
) {
  return lockSoloModelPicks(scope, async () => {
    const saved = await transactModelPicks(scope, [key], (tx) => {
      const revision = tx.revision(key);
      const picks = { ...parseSoloModelPicks(revision) };
      for (const [pubkey, pick] of edits) {
        if (pick) picks[pubkey] = pick;
        else delete picks[pubkey];
      }
      const version = tx.write(key, picks);
      return { picks, version };
    });
    publishModelPicks(scope);
    return saved;
  });
}
