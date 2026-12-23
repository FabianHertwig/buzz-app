import { useState } from "react";

/**
 * The rows a multi-pick list shows first: those checked when it opened, or
 * when its search last changed. Checking or unchecking while it shows moves
 * no row, so the row under the pointer stays put.
 */
export function useCheckedAtOpen<T>(
  checked: readonly T[],
  /** Changes when the list opens again or its search changes. */
  view: string,
): readonly T[] {
  const [snapshot, setSnapshot] = useState(() => ({ view, rows: checked }));
  if (snapshot.view === view) return snapshot.rows;
  setSnapshot({ view, rows: checked });
  return checked;
}

/** `rows` split into those in `first` and the rest, each in its own order. */
export function splitChecked<T>(
  rows: readonly T[],
  first: ReadonlySet<string>,
  key: (row: T) => string,
): [checked: T[], rest: T[]] {
  const checked: T[] = [];
  const rest: T[] = [];
  for (const row of rows) (first.has(key(row)) ? checked : rest).push(row);
  return [checked, rest];
}
