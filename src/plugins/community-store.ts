import { type RosterReader, readRoster } from "../features/communities/roster";
import type { EventData } from "../features/relay/events";
import type { PluginStoreHost } from "../features/relay/transport";

// A community's plugin store is one git repository on its relay. What is on its
// default branch is the store. A plugin gets there as a submission: a branch
// holding the plugin's folder and an event asking the store's keeper to take it.

type StoreEvent = EventData;

export const STORE = "plugin-store";
const ANNOUNCEMENT = 30617;
const SUBMISSION = 1618;
const MERGED = 1631;
const DECLINED = 1632;
const MAX_SUBMISSIONS = 100;

export type StoreSession = RosterReader &
  Readonly<{
    viewer?: string | undefined;
    pluginStore?: PluginStoreHost | undefined;
  }>;

/** The store's announcement and who decides what joins it. */
export type Store = Readonly<{ announcement: StoreEvent; keepers: string[] }>;

export type Submission = Readonly<{
  event: string;
  author: string;
  plugin: string;
  name: string;
  description: string;
  commit: string;
  /** The submitted manifest.json, exactly as it would be merged. */
  manifest: string;
  createdAt: number;
}>;

const tag = (event: StoreEvent, name: string) =>
  event.tags.find((item) => item[0] === name)?.[1];
const address = (store: Store) =>
  `${ANNOUNCEMENT}:${store.announcement.pubkey}:${STORE}`;

/** Everything sent to a store and decided in it, for a live view of what waits. */
export const storeActivity = (store: Store) => [
  {
    kinds: [SUBMISSION, MERGED, DECLINED],
    "#a": [address(store)],
    limit: MAX_SUBMISSIONS * 3,
  },
];

const deletes = (deletion: StoreEvent, announcement: StoreEvent) =>
  deletion.kind === 5 &&
  deletion.pubkey === announcement.pubkey &&
  deletion.created_at >= announcement.created_at &&
  deletion.tags.some(
    ([name, value]) =>
      (name === "a" &&
        value === `${ANNOUNCEMENT}:${announcement.pubkey}:${STORE}`) ||
      (name === "e" && value === announcement.id),
  );

/**
 * This community's plugin store, or null when it has none. A relay that keeps
 * the store itself signs its announcement. Elsewhere it is the repository of
 * that name the community's owner keeps; anyone else's is not the store. The
 * community's owners decide what joins it.
 */
export async function storeOf(
  session: RosterReader,
  signal?: AbortSignal,
): Promise<Store | null> {
  const keepers: string[] = [];
  try {
    for (const member of (await readRoster(session, signal)) ?? [])
      if (member.role === "owner") keepers.push(member.pubkey);
  } catch {
    // Without a member list only the relay's own store counts, with no keeper.
  }
  const authors = [
    ...(session.relayAuthor ? [session.relayAuthor] : []),
    ...keepers,
  ];
  if (!authors.length) return null;
  const settings = { fresh: true, ...(signal ? { signal } : {}) };
  const [announced, deletions] = await Promise.all([
    session.read(
      [{ kinds: [ANNOUNCEMENT], authors, "#d": [STORE], limit: 20 }],
      settings,
    ),
    session.read(
      [
        {
          kinds: [5],
          authors,
          "#a": authors.map((author) => `${ANNOUNCEMENT}:${author}:${STORE}`),
          limit: 100,
        },
      ],
      settings,
    ),
  ]);
  for (const author of authors) {
    const [newest] = announced
      .filter(
        (event) =>
          event.kind === ANNOUNCEMENT &&
          event.pubkey === author &&
          tag(event, "d") === STORE,
      )
      .sort((a, b) => b.created_at - a.created_at);
    if (newest && !deletions.some((deletion) => deletes(deletion, newest)))
      return { announcement: newest, keepers };
  }
  return null;
}

export class StoreRefusal extends Error {
  constructor(readonly reason: "none" | "same" | "changed" | "failed") {
    super(
      {
        none: "This community has no plugin store.",
        same: "The store already has this version of the plugin.",
        changed: "This submission is not what was shown. Nothing was added.",
        failed: "The community's store could not be reached. Try again.",
      }[reason],
    );
  }
}

const manifestOf = (text: string) => {
  try {
    const value = JSON.parse(text) as Record<string, unknown>;
    return typeof value.id === "string" ? value : null;
  } catch {
    return null;
  }
};
const words = (value: unknown, limit: number) =>
  typeof value === "string" ? value.trim().slice(0, limit) : "";

/** Sends the installed release of a plugin to the store's keepers for review. */
export async function submitPlugin(
  session: StoreSession,
  plugin: { id: string; revision: string },
  signal: AbortSignal,
): Promise<void> {
  const host = session.pluginStore;
  const store = host && (await storeOf(session, signal));
  if (!host || !store) throw new StoreRefusal("none");
  const owner = store.announcement.pubkey;
  const sent = await host.submit(owner, plugin, signal).catch((error) => {
    throw new StoreRefusal(
      (error as { status?: number }).status === 409 ? "same" : "failed",
    );
  });
  const name = words(manifestOf(sent.manifest)?.name, 100) || plugin.id;
  const event = await host.writer.sign(
    {
      kind: SUBMISSION,
      created_at: Math.floor(Date.now() / 1000),
      tags: [
        ["a", address(store)],
        ...[...new Set([owner, ...store.keepers])].map((key) => ["p", key]),
        ["subject", `Add ${name} to the store`],
        ["c", sent.commit],
        ["clone", sent.clone],
        ["branch-name", sent.branch],
      ],
      content: sent.manifest,
    },
    signal,
  );
  await host.writer.publish(event, signal);
}

/** Submissions nobody has decided on, newest first: all of them for a keeper, else this person's own. */
export async function submissions(
  session: StoreSession,
  store: Store,
  signal?: AbortSignal,
): Promise<Submission[]> {
  const viewer = session.viewer;
  if (!viewer) return [];
  const settings = { fresh: true, ...(signal ? { signal } : {}) };
  const keeper = store.keepers.includes(viewer);
  const sent = await session.read(
    [
      {
        kinds: [SUBMISSION],
        "#a": [address(store)],
        ...(keeper ? {} : { authors: [viewer] }),
        limit: MAX_SUBMISSIONS,
      },
    ],
    settings,
  );
  if (!sent.length) return [];
  const decided = await session.read(
    [
      {
        kinds: [MERGED, DECLINED],
        authors: [
          ...new Set([...store.keepers, ...sent.map((event) => event.pubkey)]),
        ],
        "#e": sent.map((event) => event.id),
        limit: MAX_SUBMISSIONS * 2,
      },
    ],
    settings,
  );
  const closed = new Set(
    decided
      .filter(
        (event) =>
          (event.kind === MERGED || event.kind === DECLINED) &&
          // A keeper decides; the person who sent it may only take it back.
          (store.keepers.includes(event.pubkey) || event.kind === DECLINED),
      )
      .flatMap((event) =>
        event.tags
          .filter(
            ([name, id]) =>
              name === "e" &&
              (store.keepers.includes(event.pubkey) ||
                sent.some(
                  (item) => item.id === id && item.pubkey === event.pubkey,
                )),
          )
          .map(([, id]) => id),
      ),
  );
  const open: Submission[] = [];
  for (const event of [...sent].sort((a, b) => b.created_at - a.created_at)) {
    const manifest = manifestOf(event.content);
    const commit = tag(event, "c");
    if (
      event.kind !== SUBMISSION ||
      tag(event, "a") !== address(store) ||
      closed.has(event.id) ||
      !manifest ||
      !commit ||
      // One open submission a plugin and person: the newest.
      open.some(
        (item) => item.plugin === manifest.id && item.author === event.pubkey,
      )
    )
      continue;
    open.push({
      event: event.id,
      author: event.pubkey,
      plugin: manifest.id as string,
      name: words(manifest.name, 100) || (manifest.id as string),
      description: words(manifest.description, 300),
      commit,
      manifest: event.content,
      createdAt: event.created_at,
    });
  }
  return open;
}

async function decide(
  session: StoreSession,
  store: Store,
  submission: Submission,
  kind: typeof MERGED | typeof DECLINED,
  extra: string[][],
  signal: AbortSignal,
) {
  const host = session.pluginStore;
  if (!host) throw new StoreRefusal("none");
  const event = await host.writer.sign(
    {
      kind,
      created_at: Math.floor(Date.now() / 1000),
      tags: [
        ["e", submission.event, "", "root"],
        ["p", submission.author],
        ["a", address(store)],
        ...extra,
      ],
      content: "",
    },
    signal,
  );
  await host.writer.publish(event, signal);
}

/** Takes a submission into the store: only its plugin's folder, only with the manifest shown. */
export async function approveSubmission(
  session: StoreSession,
  store: Store,
  submission: Submission,
  signal: AbortSignal,
): Promise<void> {
  const host = session.pluginStore;
  if (!host) throw new StoreRefusal("none");
  const merged = await host
    .merge(store.announcement.pubkey, submission, signal)
    .catch((error) => {
      throw new StoreRefusal(
        (error as { status?: number }).status === 409 ? "changed" : "failed",
      );
    });
  await decide(
    session,
    store,
    submission,
    MERGED,
    [["merge-commit", merged.commit]],
    signal,
  );
}

/** Turns a submission down, or takes back one's own. */
export const declineSubmission = (
  session: StoreSession,
  store: Store,
  submission: Submission,
  signal: AbortSignal,
) => decide(session, store, submission, DECLINED, [], signal);
