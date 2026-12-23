/** Message kinds that may appear as a thread root or reply. */
export const isThreadContent = (event: { kind: number }) =>
  [9, 40002, 40008].includes(event.kind);

export function threadChannel(event: {
  readonly tags: readonly (readonly string[])[];
}) {
  const channels = event.tags.filter(([name]) => name === "h");
  return channels.length === 1 ? channels[0]?.[1] : undefined;
}

/** NIP-10 matches relay ingest: last valid marked root/reply wins; a lone root is not a reply. */
export function threadReference(event: {
  readonly tags: readonly (readonly string[])[];
}) {
  if (references.has(event.tags)) return references.get(event.tags);
  const found = readReference(event.tags);
  references.set(event.tags, found);
  return found;
}

const references = new WeakMap<
  readonly (readonly string[])[],
  { rootId: string; parentId: string } | undefined
>();

function readReference(tags: readonly (readonly string[])[]) {
  let root: string | undefined;
  let reply: string | undefined;
  for (const [name, value, , marker] of tags) {
    if (name !== "e" || !value || !/^[0-9a-f]{64}$/i.test(value)) continue;
    if (marker === "root") root = value.toLowerCase();
    if (marker === "reply") reply = value.toLowerCase();
  }
  return reply ? { rootId: root ?? reply, parentId: reply } : undefined;
}

/** The thread a channel copy of a reply was shared from, from its signed
 * `buzz:sent-from-thread` tag, with the root's excerpt it carries. */
export function sentFromThread(event: {
  readonly tags: readonly (readonly string[])[];
}) {
  const tag = event.tags.find(
    ([name, id]) =>
      name === "buzz:sent-from-thread" && id && /^[0-9a-f]{64}$/.test(id),
  );
  return tag?.[1]
    ? {
        rootId: tag[1],
        excerpt: tag[2] ? Array.from(tag[2]).slice(0, 64).join("") : undefined,
      }
    : undefined;
}
