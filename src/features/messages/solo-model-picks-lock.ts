const writing = new Map<string, number>();

/** One scope lock also covers New chat transfers and purge, never delivery. */
export async function lockSoloModelPicks<T>(scope: string, run: () => T) {
  if (!navigator.locks) throw new Error("Window ownership is unavailable.");
  writing.set(scope, (writing.get(scope) ?? 0) + 1);
  try {
    return await navigator.locks.request(`buzz-solo-model-picks:${scope}`, run);
  } finally {
    const left = (writing.get(scope) ?? 1) - 1;
    if (left) writing.set(scope, left);
    else writing.delete(scope);
  }
}

/** Whether this window has a lock request waiting or running for the scope. */
export const writingSoloModelPicks = (scope: string) => writing.has(scope);
