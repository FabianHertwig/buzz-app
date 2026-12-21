import type { PluginManifest } from "./api";
import type { PluginRelease } from "./types";

// Adding a signature changes publisher metadata, not the artifact revision.
export function samePluginRelease(
  left: PluginRelease | undefined,
  right: PluginRelease | undefined,
) {
  return (
    !!left &&
    !!right &&
    left.revision === right.revision &&
    (left.publisher ?? null) === (right.publisher ?? null)
  );
}

/** Whether `next` declares `host.processes[].agentEnv` on a process where
 * `previous` does not effectively grant it (for example an install from before
 * Buzz disclosed external `agentEnv` whose grant was stripped until reviewed). */
export function grantsMoreProcessAgentEnv(
  next: { manifest?: PluginManifest | undefined } | undefined,
  previous: { manifest?: PluginManifest | undefined } | undefined,
) {
  const before = new Set(
    (previous?.manifest?.host?.processes ?? [])
      .filter((process) => process.agentEnv)
      .map((process) => process.id),
  );
  return (next?.manifest?.host?.processes ?? []).some(
    (process) => process.agentEnv && !before.has(process.id),
  );
}
