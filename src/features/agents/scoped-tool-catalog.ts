/** An experimental, harness-owned binding between a model endpoint and a
 * Codex thread. The request body never selects a thread. */
export function scopedToolCatalog<T>(read: (thread: string) => Promise<T>) {
  let thread: string | undefined;
  let closed = false;
  let generation = 0;
  return {
    bind(id: string) {
      if (closed || !id || thread !== undefined)
        throw new Error("Catalog binding unavailable");
      thread = id;
    },
    async snapshot(): Promise<T | undefined> {
      if (closed || thread === undefined) return undefined;
      const version = generation;
      const value = await read(thread);
      return closed || version !== generation ? undefined : value;
    },
    close() {
      closed = true;
      generation++;
      thread = undefined;
    },
  };
}
