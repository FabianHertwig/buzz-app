/** The names of checks that stay pending until a person acts, such as an
 * approval gate, as other plugins give them. GitHub does not say which those
 * are: a commit status that waits on a person looks like one that waits on a
 * build. */
export type ManualChecks = Readonly<{
  has(name: string): boolean;
  /** Adds exact check names, each a check run's `name` or a commit status's
   * `context`, without the workflow GitHub's pages can put in front, until the
   * release it returns is called. A name several callers added stays until each
   * has released it. */
  add(names: readonly string[]): () => void;
}>;

export function createManualChecks(): ManualChecks {
  const added = new Set<ReadonlySet<string>>();
  return {
    has: (name) => [...added].some((names) => names.has(name)),
    add(names) {
      const own = new Set(names);
      added.add(own);
      return () => {
        added.delete(own);
      };
    },
  };
}
