/**
 * Sends the viewer's thread follows to the relay and keeps a copy of what it
 * holds, per `docs/buzz-v1-activity.md` "What a client does" in block/buzz.
 * One way: the synced NIP-RS choices stay the durable record, and nothing read
 * from the relay is written to them. Each one the relay lacks, or holds an
 * older choice for, is sent as a `set_follow` with its own time, so none can
 * undo a newer choice made elsewhere. One made in this window goes at once.
 * Any other waits for a read, as the relay usually has it.
 */

import {
  ACTIVITY_MAX_INTENTS,
  isActivityChannelUuid,
  type ReadIntent,
  type RelayFollow,
} from "./activity-api";
import { carryBackoff } from "./activity-carryover";
import { ActivityReadError, type ActivityStore } from "./activity-store";
import { outdates, type FollowEntry, type RelayFollows } from "./follow-sync";

/** Pages one read takes at most; the next read continues from there. */
const READ_PAGES = 20;
/** A focus this soon after the last read does not read again: a follow made on
 * another device also arrives live over NIP-RS, and is read for then. */
export const FOLLOWS_READ_FLOOR_MS = 60_000;
/** A choice dated further ahead than this is ignored: the next one, stamped
 * later still, could reach the top of the range, where none can replace it.
 * A day leaves room for a slow clock here. */
const AHEAD_SECONDS = 86_400;

export type FollowChoices = Readonly<{
  /** Synced choices by `channel:root`, without the relay's. */
  entries(): ReadonlyMap<string, FollowEntry>;
  /** The ones made in this window. */
  own(): ReadonlyMap<string, FollowEntry>;
  setRelay(relay: RelayFollows): void;
  subscribe(listener: () => void): () => void;
}>;
type Channel = Readonly<{ id: string; dm: boolean }>;
type FollowStore = Pick<
  ActivityStore,
  "supportsFollowSync" | "readFollows" | "sendFollows" | "refresh"
>;

const TIES = ["followed", "auto", "unfollowed"];
const keyOf = (follow: Pick<RelayFollow, "channelId" | "rootId">) =>
  `${follow.channelId}:${follow.rootId}`;
const channelOf = (key: string) => key.slice(0, key.indexOf(":"));

const same = (a: FollowEntry | undefined, b: FollowEntry) =>
  a?.at === b.at && a.follow === b.follow;

/** Whether a failure may clear by itself. The relay's other refusals won't. */
const transient = (error: unknown) =>
  !(error instanceof ActivityReadError) ||
  error.status === 408 ||
  error.status === 429 ||
  error.status >= 500;

export function createFollowRelay({
  store,
  choices,
  channels,
  random = Math.random,
  now = Date.now,
}: {
  store: FollowStore;
  choices: FollowChoices;
  /** Channels the viewer is in: the relay refuses a follow anywhere else. */
  channels(): readonly Channel[];
  random?: () => number;
  now?: () => number;
}) {
  const known = new Map<string, RelayFollow>();
  /** Each choice the relay refused: not sent again this session, but for a
   * `blocked` one once its channel is joined. One an older replica called
   * `invalid` mid-rollout goes out with the next session. */
  const refused = new Map<string, FollowEntry & { blocked: boolean }>();
  let after = 0;
  /** A join's read from the start is due. Until it starts, only choices made
   * in this window go out. */
  let restart = false;
  let loaded = false;
  /** Something learned is not published yet, maybe from a read cut short. */
  let changed = false;
  let readAt = Number.NEGATIVE_INFINITY;
  let reading: Promise<void> | undefined;
  let again = false;
  let sending = false;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const dated = (at: number) => at <= now() / 1000 + AHEAD_SECONDS;
  /** Keeps the newer choice, or at the same second the later in `TIES`: a read
   * and a write's answer can cross. */
  const learn = (follow: RelayFollow) => {
    const key = keyOf(follow);
    const held = known.get(key);
    const newer =
      !held ||
      follow.at > held.at ||
      (follow.at === held.at &&
        TIES.indexOf(follow.follow) > TIES.indexOf(held.follow));
    if (!newer || !dated(follow.at)) return;
    known.set(key, follow);
    changed = true;
  };

  const publish = () => {
    if (!changed) return;
    changed = false;
    choices.setRelay(new Map(known));
  };
  /** One timer for both directions: a retry reads, then sends. A refusal for
   * good sends nothing more until a later trigger reads. */
  const retry = (retryAfterMs: number, error?: unknown) => {
    if (closed) return;
    if (!transient(error)) {
      loaded = false;
      readAt = now();
      return;
    }
    clearTimeout(timer);
    timer = setTimeout(
      () => {
        timer = undefined;
        void read();
      },
      Math.max(retryAfterMs, carryBackoff(failures++, random)),
    );
  };

  /** The choices among `from` that no newer one replaced and that the relay
   * lacks and could hold: in a channel the viewer is in, and not a DM, where it
   * takes no unfollow. */
  function due(from: ReadonlyMap<string, FollowEntry>) {
    const synced = choices.entries();
    const candidates = [...from].filter(
      ([key, entry]) =>
        same(synced.get(key), entry) && outdates(entry, known.get(key)),
    );
    if (!candidates.length) return [];
    const dm = new Map(channels().map((channel) => [channel.id, channel.dm]));
    return candidates.flatMap(([key, entry]) => {
      const [channelId = "", rootId = ""] = key.split(":");
      if (
        dm.get(channelId) !== false ||
        !isActivityChannelUuid(channelId) ||
        !dated(entry.at) ||
        same(refused.get(key), entry)
      )
        return [];
      const intent = {
        type: "set_follow",
        target: { channelId, rootId },
        follow: entry.follow ? "followed" : "unfollowed",
        at: entry.at,
      } satisfies ReadIntent;
      return [{ key, entry, intent }];
    });
  }

  /** Sends what the relay lacks of `from`, once its own copy is read. */
  async function send(from: ReadonlyMap<string, FollowEntry>) {
    if (closed || !loaded || sending || timer) return;
    sending = true;
    let sent = false;
    try {
      while (loaded) {
        const batch = due(restart ? choices.own() : from).slice(
          0,
          ACTIVITY_MAX_INTENTS,
        );
        if (!batch.length) break;
        const result = await store.sendFollows(
          batch.map(({ intent }) => intent),
        );
        if (closed) return;
        if (result.failed) return retry(result.retryAfterMs, result.error);
        // First: a newer choice made elsewhere may have stood instead.
        result.follows.forEach(learn);
        batch.forEach(({ key, entry, intent }, index) => {
          const outcome = result.outcomes[index];
          if (outcome === "blocked" || outcome === "invalid") {
            refused.set(key, { ...entry, blocked: outcome === "blocked" });
            return;
          }
          sent = true;
          if (outcome === "applied")
            learn({ ...intent.target, follow: intent.follow, at: intent.at });
        });
        if (result.outcomes.includes("unknown")) return retry(0);
      }
      // Only here: a read that works says nothing about a write that fails.
      failures = 0;
    } finally {
      sending = false;
      if (!closed) publish();
      // One list read after the last batch, for the rows they changed.
      if (sent) store.refresh();
      check();
    }
  }

  /** The synced choices changed. Only one made in this window goes without a
   * read that could show the relay has it. */
  function check() {
    // A read sends what it finds missing; a send ends here again.
    if (closed || !loaded || reading || sending || timer) return;
    const own = choices.own();
    if (due(own).length) void send(own);
    else if (!restart && due(choices.entries()).length) void read();
  }

  async function pages() {
    if (restart) {
      after = 0;
      loaded = false;
    }
    restart = false;
    for (let page = 0; page < READ_PAGES; page++) {
      const read = await store.readFollows(after);
      if (closed) return;
      if (read.reset) {
        if (after === 0) break;
        after = 0;
        known.clear();
        changed = true;
        continue;
      }
      read.follows.forEach(learn);
      after = read.next;
      if (!read.more) break;
    }
    loaded = true;
    readAt = now();
    publish();
  }

  /** Reads what changed since the last read, or everything the first time,
   * then sends. Calls made meanwhile share one more read. */
  function read(): Promise<void> {
    if (closed || !store.supportsFollowSync || timer) return Promise.resolve();
    if (reading) {
      again = true;
      return reading;
    }
    const run = async () => {
      try {
        let covered: ReadonlyMap<string, FollowEntry>;
        do {
          again = false;
          covered = choices.entries();
          await pages();
        } while (again && !closed);
        void send(covered);
      } catch (error) {
        retry(
          error instanceof ActivityReadError ? error.retryAfterMs : 0,
          error,
        );
      }
    };
    reading = run().finally(() => {
      reading = undefined;
      // For a choice that arrived meanwhile, when this read had none to send.
      check();
    });
    return reading;
  }

  const stop = choices.subscribe(check);
  return {
    read,
    /** Reads, unless another read just did or is doing so. */
    readIfStale: () =>
      reading || now() - readAt < FOLLOWS_READ_FLOOR_MS ? check() : void read(),
    /** The viewer joined these. Earlier choices in them are behind the
     * position already read, so the next read is from the start. */
    joined(channelIds: ReadonlySet<string>) {
      for (const [key, { blocked }] of refused)
        if (blocked && channelIds.has(channelOf(key))) refused.delete(key);
      restart = true;
    },
    dispose() {
      closed = true;
      clearTimeout(timer);
      stop();
    },
  };
}
