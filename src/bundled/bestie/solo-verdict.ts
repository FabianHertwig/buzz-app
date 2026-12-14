import { useSyncExternalStore } from "react";

export type SoloVerdict = "verified" | "rejected";

const verdicts = new Map<string, SoloVerdict>();
const listeners = new Set<() => void>();

const key = (scope: string, agent: string, solo: string) =>
  JSON.stringify([scope, agent, solo]);

/** What this run of Buzz last found when it checked the owner's Solo against
 * the provider's claim and the relay's roster. Held in memory only, so every
 * start checks again. */
export function setSoloVerdict(
  scope: string,
  agent: string,
  solo: string,
  verdict: SoloVerdict | undefined,
) {
  const id = key(scope, agent, solo);
  if (verdict === verdicts.get(id)) return;
  if (verdict) verdicts.set(id, verdict);
  else verdicts.delete(id);
  for (const listener of [...listeners]) listener();
}

export function soloVerdict(scope: string, agent: string, solo: string) {
  return verdicts.get(key(scope, agent, solo));
}

export function useSoloVerdict(
  scope: string | undefined,
  agent: string | undefined,
  solo: string | undefined,
) {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    () =>
      scope && agent && solo
        ? verdicts.get(key(scope, agent, solo))
        : undefined,
  );
}
