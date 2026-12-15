const STABLE = Symbol("stable array");

/** Freezes `items` in development and test builds. In production it returns
 * them unfrozen. JavaScriptCore turns a frozen array into sparse array
 * storage, so every indexed read and iteration of it is several times slower,
 * which adds up for arrays rebuilt per message or per update. Keep the
 * `readonly` type either way; production enforces it by contract only.
 *
 * Use `Object.freeze` instead for arrays built once (module constants, shared
 * empty singletons) and for data that guards an integrity boundary, such as
 * the tags of an admitted event. Use `publishStable` for an array that a cache
 * keyed by array identity reads. */
export function freezeArray<T extends readonly unknown[]>(
  items: T,
): Readonly<T> {
  return import.meta.env?.DEV ? Object.freeze(items) : items;
}

/** `freezeArray`, plus a hidden tag that `isStableArray` checks in O(1), for
 * the arrays that feed identity caches. Tagging in every build avoids
 * JavaScriptCore's slow `Object.isFrozen` scan on frozen arrays and skips
 * re-freezing when the same array is republished. Tagging costs more per array
 * than freezing on V8, so do not use it for arrays that no cache reads. */
export function publishStable<T extends readonly unknown[]>(
  items: T,
): Readonly<T> {
  if (Object.hasOwn(items, STABLE)) return items;
  if (Object.isExtensible(items)) {
    // Not enumerable, so spread, Object.assign and deep equality never see it;
    // not configurable, so it cannot be removed or redefined.
    Object.defineProperty(items, STABLE, { value: true });
  }
  return freezeArray(items);
}

/** Whether `items` will never change: published through `publishStable`, or
 * frozen. Checks the tag first so published arrays skip `Object.isFrozen`. */
export function isStableArray(items: readonly unknown[]): boolean {
  return Object.hasOwn(items, STABLE) || Object.isFrozen(items);
}
