export const RELAY_SCAN_PAGE = 500;
const MAX_EVENTS = 10_000;
type Filter = Readonly<Record<string, unknown>>;

/** Visit a relay query in newest-first order. False marks an incomplete scan. */
export async function scanRelayEvents<
  T extends { id: string; created_at: number },
>(
  query: (filters: readonly Filter[]) => Promise<readonly T[]>,
  filter: Filter,
  visit: (event: T) => boolean,
) {
  let count = 0;
  let cursor: { until: number; before_id: string } | undefined;
  for (;;) {
    const limit = Math.min(RELAY_SCAN_PAGE, MAX_EVENTS - count + 1);
    const page = await query([{ ...filter, ...cursor, limit }]);
    for (const event of page) {
      if (++count > MAX_EVENTS || !visit(event)) return false;
    }
    const last = page.at(-1);
    if (!last || page.length < limit) return true;
    cursor = { until: last.created_at, before_id: last.id };
  }
}
