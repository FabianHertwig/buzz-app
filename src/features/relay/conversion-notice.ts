import type { EventData } from "./events";
import type { Outbox } from "./outbox";

/** The converter's ordinary message that explains a group DM becoming a
 * channel. Builds that know the `conversion` tag show it as a quiet line;
 * older ones show this text under the converter's name. */
export function conversionNotice(id: string, command: string, name: string) {
  return {
    kind: 9,
    content: `I changed this conversation to a private channel: ${name}`,
    tags: [
      ["h", id],
      ["conversion", command, name],
    ],
  };
}

/** The channel and conversion command a queued notice names. */
export function conversionNoticeClaim(event: Pick<EventData, "kind" | "tags">) {
  if (event.kind !== 9) return;
  const command = event.tags.find(([name]) => name === "conversion")?.[1];
  const channelId = event.tags.find(([name]) => name === "h")?.[1];
  return command && channelId ? { channelId, command } : undefined;
}

/** Notices this device saved before a conversion and never released, because
 * the app stopped in between. A notice whose conversion landed is sent; one
 * whose conversion did not is dropped. A relay that cannot answer yet leaves
 * it for `again`. Only notices restored at start: a live conversion releases
 * its own. */
export function settleConversionNotices(
  outbox: Pick<Outbox, "ready" | "snapshot" | "retry" | "dismiss">,
  viewer: string,
  prove: (channelId: string, command: string) => Promise<string | undefined>,
) {
  let restored: Set<string> | undefined;
  let running = false;
  /** Resolves true once nothing restored is left undecided. */
  return async function again(): Promise<boolean> {
    if (running) return false;
    running = true;
    try {
      await outbox.ready();
      restored ??= new Set(
        outbox
          .snapshot()
          .filter((item) => item.held && conversionNoticeClaim(item.event))
          .map((item) => item.event.id),
      );
      for (const item of outbox.snapshot()) {
        const { id } = item.event;
        const claim = conversionNoticeClaim(item.event);
        if (!restored.has(id) || !claim) continue;
        if (item.delivery === "accepted" || item.delivery === "seen") {
          restored.delete(id);
          continue;
        }
        let by: string | undefined;
        try {
          by = await prove(claim.channelId, claim.command);
        } catch {
          continue;
        }
        restored.delete(id);
        if (by === viewer) outbox.retry(id, undefined, async () => {});
        else await outbox.dismiss(id).catch(() => {});
      }
      return restored.size === 0;
    } finally {
      running = false;
    }
  };
}
