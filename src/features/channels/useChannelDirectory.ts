import { useCallback, useEffect, useRef, useState } from "react";
import type { ChannelQueries } from "../relay/contracts";

const noCounts: ReadonlyMap<string, number> = new Map();
/** A failed count waits this long before its row may ask again, doubling
 * with each failure up to `RETRY_MAX`. */
const RETRY_FIRST = 5_000;
const RETRY_MAX = 5 * 60_000;

/** Member counts for the directory rows someone has seen: `show` takes the
 * ids in view, and each id is read once per mount. The first rows read at
 * once; later ones a moment after they show, so a fast scroll reads in one
 * batch. A failed read is tried again when its row next shows, after a
 * back-off, so scrolling past it doesn't repeat a failing read. */
export function useMemberCounts(
  channels: Pick<ChannelQueries, "readMemberCounts">,
) {
  const [counts, setCounts] = useState(noCounts);
  const asked = useRef(new Set<string>());
  const failures = useRef(new Map<string, { count: number; at: number }>());
  const queue = useRef(new Set<string>());
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const controller = useRef<AbortController>(undefined);
  const first = useRef(true);
  useEffect(
    () => () => {
      clearTimeout(timer.current);
      controller.current?.abort();
    },
    [],
  );
  const read = channels.readMemberCounts;
  const show = useCallback(
    (ids: readonly string[]) => {
      if (!read) return;
      const now = Date.now();
      for (const id of ids) {
        const failure = failures.current.get(id);
        const waiting =
          failure &&
          now - failure.at <
            Math.min(RETRY_MAX, RETRY_FIRST * 2 ** (failure.count - 1));
        if (!asked.current.has(id) && !waiting) {
          asked.current.add(id);
          queue.current.add(id);
        }
      }
      if (!queue.current.size || timer.current) return;
      const flush = () => {
        timer.current = undefined;
        const batch = [...queue.current];
        queue.current.clear();
        controller.current ??= new AbortController();
        const { signal } = controller.current;
        const fail = (ids: readonly string[]) => {
          const at = Date.now();
          for (const id of ids) {
            asked.current.delete(id);
            const count = (failures.current.get(id)?.count ?? 0) + 1;
            failures.current.set(id, { count, at });
          }
        };
        read(batch, { signal }).then(
          ({ counts: found, failed }) => {
            if (signal.aborted) return;
            for (const id of found.keys()) failures.current.delete(id);
            fail(failed);
            if (found.size)
              setCounts((previous) => new Map([...previous, ...found]));
          },
          () => fail(batch),
        );
      };
      if (first.current) {
        first.current = false;
        flush();
      } else timer.current = setTimeout(flush, 100);
    },
    [read],
  );
  return { counts, show };
}
