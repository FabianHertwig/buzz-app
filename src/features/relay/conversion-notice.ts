import type { EventData } from "./events";
import type { Outbox } from "./outbox";

/** What the converter did, before the channel's name. One wording for the
 * fallback message and the line newer builds show in its place. */
export const CONVERSION_TEXT =
  "changed this conversation to a private channel: ";

/** The converter's ordinary message that explains a group DM becoming a
 * channel. Builds that know the `conversion` tag show it as a quiet line;
 * older ones show this text under the converter's name. */
export function conversionNotice(id: string, command: string, name: string) {
  return {
    kind: 9,
    content: `I ${CONVERSION_TEXT}${name}`,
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

/** A notice held in this window, with the controls of its hold. */
type HeldNotice = { id: string; release(): void; refuse(): void };
/** Longer than a publication can stay in flight after its caller left, or
 * than a conversion published just before a restart takes to be readable. */
export const IN_FLIGHT_MS = 30_000;
type Settler = { adopt(notice: HeldNotice): void };
const settlers = new WeakMap<object, Settler>();

/** Posts the notice of a conversion known to have landed. A live hold is
 * released. A notice that can no longer go out as it is, because its attempt
 * timed out while held or it was saved by an earlier run of the app and may
 * be too old for the relay to take, is replaced by a new copy; it was never
 * published, so the copy is the only one. */
export function postConversionNotice(
  outbox: Pick<Outbox, "snapshot" | "send" | "dismiss">,
  template: Pick<EventData, "kind" | "content" | "tags">,
  held?: HeldNotice,
) {
  const queued = outbox.snapshot();
  const own = held && queued.find(({ event }) => event.id === held.id);
  if (held && own && own.delivery !== "failed") return held.release();
  held?.refuse();
  const command = conversionNoticeClaim(template)?.command;
  const replaced = new Set(
    queued
      .filter(
        ({ event, held: saved, delivery }) =>
          conversionNoticeClaim(event)?.command === command &&
          (event.id === held?.id || saved || delivery === "failed"),
      )
      .map(({ event }) => event.id),
  );
  // Another copy is already on its way or delivered.
  if (
    !queued.some(
      ({ event }) =>
        !replaced.has(event.id) &&
        conversionNoticeClaim(event)?.command === command,
    )
  )
    outbox.send({
      kind: template.kind,
      content: template.content,
      tags: template.tags.map((tag) => [...tag]),
    });
  for (const id of replaced) void outbox.dismiss(id).catch(() => {});
}

/** Hand over a held notice whose conversion is uncertain. The stored
 * conversion decides: the notice is sent if it landed and dropped if it did
 * not, now or once the relay can answer. */
export function adoptConversionNotice(
  outbox: Pick<Outbox, "dismiss">,
  notice: HeldNotice,
) {
  const settler = settlers.get(outbox);
  if (settler) return settler.adopt(notice);
  notice.refuse();
  void outbox.dismiss(notice.id).catch(() => {});
}

/** Settles notices saved before a conversion whose result this device never
 * learned: those restored after the app stopped in between, and those handed
 * over with `adoptConversionNotice`. A notice whose conversion landed is sent;
 * one whose conversion did not is dropped; only that definite answer drops
 * one. A relay that cannot answer yet leaves it for the next `again`, and so
 * does a missing conversion that could still be in flight: for `IN_FLIGHT_MS`
 * after a notice was handed over or restored, a missing conversion is asked
 * about again, not taken as an answer. */
export function settleConversionNotices(
  outbox: Pick<Outbox, "ready" | "snapshot" | "send" | "dismiss">,
  viewer: string,
  prove: (
    channelId: string,
    command: string,
  ) => Promise<{ by: string } | undefined>,
) {
  // Each with the time it was restored or handed over. Restored notices have
  // no hold in this window; adopted ones bring theirs.
  let undecided: Map<string, { since: number; hold?: HeldNotice }> | undefined;
  let recheck: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let running: Promise<boolean> | undefined;
  let asked = false;
  async function settle() {
    await outbox.ready();
    undecided ??= new Map();
    if (!asked) {
      asked = true;
      for (const item of outbox.snapshot())
        if (
          item.held &&
          conversionNoticeClaim(item.event) &&
          !undecided.has(item.event.id)
        )
          undecided.set(item.event.id, { since: Date.now() });
    }
    if (!undecided.size) return true;
    const queued = new Map(
      outbox.snapshot().map((item) => [item.event.id, item]),
    );
    for (const [id, { since, hold: live }] of [...undecided]) {
      const item = queued.get(id);
      const claim = item && conversionNoticeClaim(item.event);
      if (
        !item ||
        !claim ||
        item.delivery === "accepted" ||
        item.delivery === "seen"
      ) {
        undecided.delete(id);
        continue;
      }
      let by: string | undefined;
      try {
        by = (await prove(claim.channelId, claim.command))?.by;
      } catch {
        continue;
      }
      const wait = by ? 0 : since + IN_FLIGHT_MS - Date.now();
      if (wait > 0) {
        recheck ??= setTimeout(() => {
          recheck = undefined;
          if (!stopped) void again().catch(() => {});
        }, wait);
        continue;
      }
      undecided.delete(id);
      if (by === viewer) {
        // Read again: a held attempt may have timed out during the proof.
        postConversionNotice(outbox, item.event, live);
      } else {
        live?.refuse();
        await outbox.dismiss(id).catch(() => {});
      }
    }
    return undecided.size === 0;
  }
  /** Resolves true once nothing is left undecided. */
  function again(): Promise<boolean> {
    running ??= settle().finally(() => {
      running = undefined;
    });
    return running;
  }
  settlers.set(outbox, {
    adopt(notice) {
      undecided ??= new Map();
      undecided.set(notice.id, { since: Date.now(), hold: notice });
      // A pass already running may have read the list before this joined it.
      void (running ?? Promise.resolve())
        .catch(() => {})
        .then(again)
        .catch(() => {});
    },
  });
  return {
    again,
    stop() {
      stopped = true;
      clearTimeout(recheck);
      settlers.delete(outbox);
    },
  };
}
