import type { IdentityArchives } from "../features/relay/identity-archives";

/** How often each agent checks whether its relay archived it. */
export const ARCHIVE_CHECK_MS = 60_000;

/** Re-reads the relay's NIP-IA archive now and every minute, and calls
 * `removed` once when it lists `pubkey`. An archived key can still pass
 * NIP-42 on a relay without NIP-FI, so the agent has to stop itself.
 * Returns what stops the watch. */
export function watchArchive(
  archives: Pick<IdentityArchives, "supported" | "refresh" | "state">,
  pubkey: string,
  removed: () => Promise<void>,
) {
  if (!archives.supported) return () => {};
  let done = false;
  const check = async () => {
    await archives.refresh().catch(() => {});
    if (done || archives.state(pubkey) !== "archived") return;
    stop();
    await removed();
  };
  const timer = setInterval(() => void check(), ARCHIVE_CHECK_MS);
  const stop = () => {
    done = true;
    clearInterval(timer);
  };
  void check();
  return stop;
}
