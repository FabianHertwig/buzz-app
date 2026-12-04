import { getEventHash } from "nostr-tools";
import { attestedOwner } from "../agents/owner-attestation";
import type { RelayReader } from "./reader";
import type { RelayWriter } from "./transport";
import { PublishRejected } from "./outbox";
import { isTransientFailure, readErrorKind } from "./errors";
import { retryRead } from "./read-retry";
import { yieldToHost } from "./yield";
import { hasTag, newer, type ReadFilter, type RelayEvent } from "./events";
import { openMetadata } from "./discovery";
import {
  currentStateFilters,
  decidedFrom,
  membershipUnconfirmed,
  newestRoster,
  settledRoster,
  type HeldAnswer,
} from "./held-answer";
import { FRESH_FOR } from "./store";
import {
  channelTypeTag,
  DM_VISIBILITY_KIND,
  exactLifecycleTag,
  lifecycleChannelId,
  lifecycleRecord,
  lifecycleSettings,
  lifecycleTemplate,
  ownerAgentGrant,
  type ChannelLifecycleCommand,
  type ChannelLifecycleSettings,
} from "./channel-lifecycle-protocol";
import { freezeArray } from "../../shared/freeze-array.ts";
import { pendingReceipt } from "./membership-authority";
import { createJoinRequests, type JoinState } from "./channel-join";

/** The channel state the action relied on may be out of date; refreshing
 * channels is the recovery. */
export class ChannelLifecycleStale extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChannelLifecycleStale";
  }
}

/** No automatic or same-dialog retry after a request may have reached the relay. */
export class ChannelLifecycleUnconfirmed extends ChannelLifecycleStale {
  constructor(reason: unknown) {
    super(
      `The request may have taken effect. Refresh channels before trying again. ${reason instanceof Error ? reason.message : String(reason)}`,
    );
    this.name = "ChannelLifecycleUnconfirmed";
  }
}

export type DmVisibility = Readonly<{
  status: "idle" | "loading" | "ready" | "error";
  hidden: readonly string[];
  error?: string;
  /** The error is one session recovery retries (see loadState). */
  transient?: true;
}>;
/** A failure session recovery does not retry, so the person has to. */
export const visibilityNeedsRetry = ({ status, transient }: DmVisibility) =>
  status === "error" && !transient;
export type RefreshVisibilityOptions = Readonly<{
  ifStale?: boolean;
  trailing?: boolean;
  strong?: boolean;
  consistency?: ReadFilter["consistency"];
  /** Session recovery's retry: one background read. Any refresh reads the
   * writer while a strong read that failed transiently is still owed. */
  recovery?: boolean;
}>;
export interface ChannelLifecycleCapability {
  readonly available: boolean;
  load(
    channelId: string,
    signal?: AbortSignal,
    /** The channel's relay records the caller already read, so its answer and
     * these rights share one snapshot; omitted, load reads them. */
    records?: readonly RelayEvent[],
  ): Promise<ChannelLifecycleSettings>;
  /** Resolves once the change is confirmed, or with `"requested"` when the
   * channel has a membership authority (NIP-MA) and the relay stored the
   * join or leave as a request for it to decide: nothing changed yet. */
  run(
    action: ChannelLifecycleCommand,
    channelId: string,
    signal?: AbortSignal,
    /** Checked synchronously right before publishing; false publishes nothing. */
    active?: () => boolean,
    // biome-ignore lint/suspicious/noConfusingVoidType: Commands that finish return nothing, as callers and mocks already do; only a stored request says "requested".
  ): Promise<void | "requested">;
  snapshot(): DmVisibility;
  /** The visit's join of `channelId`: in flight, waiting for the channel's
   * membership authority (NIP-MA), or failed, with its error. Every view of
   * the channel renders this one answer and keeps no copy, so none offers a
   * second request or shows an outcome the others do not. It lasts for the
   * visit, in memory, while a notice for the channel is watching. A listing of
   * the viewer, a leave, or `clear` ends it. `subscribe` reports changes. */
  joinState(channelId: string): JoinState;
  /** Starts the visit's join of `channelId`, unless one is in flight or
   * waiting, and needs a notice watching it. The join belongs to the channel:
   * it outlives the notice that started it while another one watches, and is
   * cancelled with the last. Read the outcome with `joinState`. */
  join(channelId: string): void;
  /** A join notice for `channelId` is showing, until the returned function is
   * called. The last notice to go ends the channel's join, so leaving and
   * coming back offers Join again. */
  watchJoin(channelId: string): () => void;
  subscribe(listener: () => void): () => void;
  /** `ifStale` lets a read that succeeded within `FRESH_FOR` answer, for
   * triggers that only suggest visibility may have changed. `trailing` needs
   * a read that starts after this call: repeated calls during a pending read
   * share one more read after it. `strong` or `consistency: "strong"` reads
   * the writer. An immediate strong refresh replaces a replica-backed one;
   * a trailing strong refresh waits for it and reads the writer afterward. */
  refreshVisibility(
    signal?: AbortSignal,
    options?: RefreshVisibilityOptions,
  ): Promise<void>;
  observeRemoval(listener: (channelId: string) => void): () => void;
}

export function createChannelLifecycle({
  reader,
  writer,
  viewer,
  relayAuthor,
  rosterAuthors,
  held,
  confirmLeft,
  canAccess,
  acceptDiscovery,
  listed,
  removed,
  deleted,
}: {
  reader?: RelayReader | undefined;
  writer?: RelayWriter | undefined;
  viewer: string;
  relayAuthor: string;
  /** The keys whose kind:39002 can be a channel's roster (its membership
   * authority under NIP-MA, else the relay; during a handoff the outgoing
   * authority too, until the next one publishes), once the channel's chain has
   * caught up with the relay. Rejects while it hasn't, or can't be settled:
   * membership is then unknown, and the caller reports the change as
   * unconfirmed, to retry. */
  rosterAuthors?:
    | ((id: string, signal?: AbortSignal) => Promise<readonly string[]>)
    | undefined;
  /** What discovery holds for a channel's roster, to decide from after a
   * response was applied; without it the response itself decides. */
  held?: HeldAnswer | undefined;
  /** NIP-MA: whether the writer's current roster, found the way the cleanup
   * of a failed send finds it (fresh metadata, then the chain followed to its
   * signer, unfiltered), no longer lists the viewer. Absent: a viewer-scoped
   * read of the signer asked decides. */
  confirmLeft?:
    | ((id: string, signal: AbortSignal) => Promise<boolean>)
    | undefined;
  canAccess(id: string): boolean;
  acceptDiscovery(events: readonly RelayEvent[]): void;
  /** Whether discovery shows the viewer on the channel's roster. Report a
   * change in it with the returned `discovered`. */
  listed?: ((id: string) => boolean) | undefined;
  removed(id: string): void;
  deleted?: (id: string) => void;
}) {
  let closed = false;
  let busy = false;
  let epoch = 0;
  // `created_at` has one-second resolution and lifecycle tags are fixed, so
  // on -> off -> on within a second would re-sign the first event's id, which
  // the relay deduplicates. Each channel's commands stay strictly increasing.
  const issued = new Map<string, number>();
  // Each in-flight operation and its scope; visibility reads have no channel.
  const controllers = new Map<AbortController, Scope>();
  const listeners = new Set<() => void>();
  const removalListeners = new Set<(channelId: string) => void>();
  let snapshot: DmVisibility = Object.freeze({
    status: "idle",
    hidden: freezeArray([]),
  });
  let visibility: RelayEvent | undefined;
  let refresh: Promise<void> | undefined;
  let refreshSignal: AbortSignal | undefined;
  let refreshController: AbortController | undefined;
  // The one read `trailing` refreshes queue behind a pending read.
  let trailing: Promise<void> | undefined;
  let trailingStrong = false;
  // A queued caller without a signal: the read outlives every caller's.
  let trailingOwned = false;
  // When this epoch's last visibility refresh succeeded.
  let refreshedAt: number | undefined;
  let refreshStrong = false;
  // A strong refresh failed transiently and none has succeeded since.
  let owedStrong = false;
  const available = !!reader && !!writer;
  const emit = (next: DmVisibility) => {
    snapshot = Object.freeze(next);
    for (const listener of listeners) listener();
  };
  const joins = createJoinRequests({
    run: (id, signal, active) => capability.run("join", id, signal, active),
    unconfirmed: (reason) => reason instanceof ChannelLifecycleUnconfirmed,
    listed: (id) => listed?.(id) === true,
    notify: () => {
      for (const listener of listeners) listener();
    },
  });
  function assertAccess(id: string) {
    if (closed) throw new DOMException("Relay session closed", "AbortError");
    if (!canAccess(id))
      throw new Error("Channel access unavailable; refresh membership");
  }
  /** The channel an operation concerns, if any, and the caller's own signal.
   * A published command only confirms: access changes, often its own effect,
   * cannot stop it. The caller, deadline, clear and dispose still do. */
  type Scope = {
    id?: string | undefined;
    caller?: AbortSignal | undefined;
    published?: boolean;
  };
  async function owned<T>(
    scope: Scope,
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (closed) throw new DOMException("Relay session closed", "AbortError");
    const controller = new AbortController();
    controllers.set(controller, scope);
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(20_000),
      ...(scope.caller ? [scope.caller] : []),
    ]);
    try {
      signal.throwIfAborted();
      return await work(signal);
    } finally {
      controllers.delete(controller);
    }
  }
  async function read(
    kinds: readonly number[],
    id: string,
    signal: AbortSignal,
    member = false,
    strong = false,
    priority: "foreground" | "background" = "foreground",
    /** The roster's authors, looked up once by the operation that validates
     * what this read returns. */
    authors: readonly string[] = [relayAuthor],
  ) {
    if (!reader)
      throw new Error("Channel actions are unavailable on this connection");
    const events = await reader.read(
      kinds.map((kind) => ({
        kinds: [kind],
        ...(strong ? { consistency: "strong" as const } : {}),
        authors: kind === 39002 ? [...authors] : [relayAuthor],
        "#d": [id],
        limit: kind === 39002 ? authors.length : 1,
        ...(member ? { "#p": [viewer] } : {}),
      })),
      { signal, fresh: true, priority },
    );
    signal.throwIfAborted();
    if (events.some((event) => !kinds.includes(event.kind)))
      throw new Error("Unexpected channel state response");
    return events;
  }
  /** Any revocation, a published command's own included, retires shared
   * reads. That is not a failed attempt for this channel; read again under
   * the same deadline. A closed reader rejects without a macrotask, so yield
   * one first or the deadline could never fire. */
  async function reread<T>(signal: AbortSignal, attempt: () => Promise<T>) {
    for (;;) {
      try {
        return await attempt();
      } catch (error) {
        if (signal.aborted || readErrorKind(error) !== "cancelled") throw error;
      }
      await yieldToHost();
      signal.throwIfAborted();
    }
  }
  async function readCurrentState(
    id: string,
    signal: AbortSignal,
    authors: readonly string[],
  ) {
    if (!reader)
      throw new Error("Channel actions are unavailable on this connection");
    const events = await reader.read(
      currentStateFilters(held, id, relayAuthor, authors),
      { signal, fresh: true, priority: "foreground" },
    );
    signal.throwIfAborted();
    if (events.some((event) => ![39000, 39001, 39002].includes(event.kind)))
      throw new Error("Unexpected channel state response");
    return events;
  }
  type OwnedAgentAction = "archive" | "unarchive" | "delete";
  async function load(
    id: string,
    signal: AbortSignal,
    // Which action needs owner-agent evidence; "any" checks for every action
    // the channel's state allows and false skips the optional profile reads.
    need: OwnedAgentAction | "any" | false = "any",
    records?: readonly RelayEvent[],
    strong = false,
  ) {
    assertAccess(id);
    // A handoff still being followed is no answer: unconfirmed, which
    // refreshing channels resolves, not a failure of the action.
    const unresolved = (error: unknown) =>
      membershipUnconfirmed(error)
        ? new ChannelLifecycleStale(error.message)
        : error;
    const authors = rosterAuthors
      ? await rosterAuthors(id, signal).catch((error: unknown) => {
          throw unresolved(error);
        })
      : [relayAuthor];
    // Permissions come from the channel's one current list, read at writer
    // consistency without `authors`, and from the roster discovery holds once
    // the response is applied; a refused or changing answer is unconfirmed,
    // not a "no".
    const read3 = records ?? (await readCurrentState(id, signal, authors));
    let decided: ReturnType<typeof decidedFrom>;
    try {
      decided = records
        ? {
            events: read3,
            signer: newestRoster(read3, id, authors)?.pubkey ?? relayAuthor,
          }
        : decidedFrom(held, acceptDiscovery, id, authors, relayAuthor, read3);
    } catch (error) {
      throw unresolved(error);
    }
    const events = decided.events;
    assertAccess(id);
    const settings = lifecycleSettings(
      events,
      id,
      viewer,
      relayAuthor,
      decided.signer,
    );
    const metadata = lifecycleRecord(events, 39000, id, relayAuthor);
    const archived =
      !!metadata && exactLifecycleTag(metadata, "archived") === "true";
    // The relay lets an owner-agent's human archive, unarchive and delete like
    // a direct owner. Read profiles only when the action fits the archive state
    // and a direct role does not already grant it. Delete implies the rest.
    const action = need === "any" ? (archived ? "unarchive" : "delete") : need;
    const granted = {
      archive: settings.canArchive,
      unarchive: settings.canUnarchive,
      delete: settings.canDelete,
    };
    if (
      !reader ||
      !action ||
      settings.canHide ||
      settings.channelType === "group" ||
      archived !== (action === "unarchive") ||
      granted[action]
    )
      return settings;
    // lifecycleSettings validated every owner against the signed member roster.
    const owners =
      lifecycleRecord(events, 39001, id, relayAuthor)?.tags.flatMap(
        ([name, pubkey, role]) =>
          name === "p" && role === "owner" && pubkey ? [pubkey] : [],
      ) ?? [];
    if (!owners.length) return settings;
    // Bound the whole optional lookup, not each batch: it must not consume the
    // lifecycle deadline and erase independently established Archive/Leave.
    const profileSignal = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
    try {
      for (let start = 0; start < owners.length; start += 4) {
        const batch = owners.slice(start, start + 4);
        const profiles = await retryRead(
          (signal) =>
            reader.read(
              batch.map((pubkey) => ({
                kinds: [0],
                ...(strong ? { consistency: "strong" as const } : {}),
                authors: [pubkey],
                limit: 1,
              })),
              { signal, fresh: true, priority: "foreground" },
            ),
          profileSignal,
        );
        profileSignal.throwIfAborted();
        assertAccess(id);
        if (
          profiles.some(
            (event) => event.kind !== 0 || !batch.includes(event.pubkey),
          )
        )
          throw new Error("Unexpected channel owner profile response");
        for (const pubkey of batch) {
          const profile = profiles
            .filter((event) => event.pubkey === pubkey)
            .reduce<RelayEvent | undefined>(newer, undefined);
          // This verifies profile provenance, NOT the relay's persisted ownership
          // mapping. The viewer signs; the relay still authorizes every Delete.
          const owner = profile && (await attestedOwner(profile));
          profileSignal.throwIfAborted();
          assertAccess(id);
          if (owner === viewer) return ownerAgentGrant(settings, archived);
        }
      }
      return settings;
    } catch (error) {
      // Optional read failures affect only owner-agent actions. Cancellation and
      // access loss still invalidate the whole result, including late replies
      // from an old session. An archived channel has no Delete to retry.
      signal.throwIfAborted();
      assertAccess(id);
      // A read the session retired, unlike the profile deadline, says nothing
      // about ownership; surface it so the caller reads again.
      if (!profileSignal.aborted && readErrorKind(error) === "cancelled")
        throw error;
      return archived
        ? settings
        : Object.freeze({ ...settings, deleteUnavailable: true });
    }
  }
  async function readVisibility(
    signal: AbortSignal,
    strong = false,
    priority: "foreground" | "background" = "foreground",
  ) {
    const events = await read(
      [DM_VISIBILITY_KIND],
      viewer,
      signal,
      true,
      strong,
      priority,
    );
    const record = lifecycleRecord(
      events,
      DM_VISIBILITY_KIND,
      viewer,
      relayAuthor,
    );
    if (record) {
      if (exactLifecycleTag(record, "p") !== viewer || record.content !== "")
        throw new Error("Invalid DM visibility snapshot");
      const hidden = record.tags
        .filter(([key]) => key === "h")
        .map((entry) => {
          if (entry.length !== 2) throw new Error("Invalid hidden DM");
          return lifecycleChannelId(entry[1] ?? "");
        });
      if (newer(visibility, record) === record) {
        visibility = record;
        emit({ status: "ready", hidden: freezeArray([...new Set(hidden)]) });
      }
    } else if (!visibility && snapshot.hidden.length > 0)
      emit({ status: "ready", hidden: freezeArray([]) });
    if (snapshot.status !== "ready")
      emit({ status: "ready", hidden: snapshot.hidden });
    return snapshot.hidden;
  }
  const capability: ChannelLifecycleCapability = Object.freeze({
    available,
    observeRemoval(listener: (channelId: string) => void) {
      removalListeners.add(listener);
      return () => {
        removalListeners.delete(listener);
      };
    },
    snapshot: () => snapshot,
    joinState: (channelId: string) => joins.state(channelId),
    join: (channelId: string) => joins.join(channelId),
    watchJoin: (channelId: string) => joins.watch(channelId),
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refreshVisibility(
      caller?: AbortSignal,
      options?: RefreshVisibilityOptions,
    ) {
      if (!reader || closed || caller?.aborted) return Promise.resolve();
      const recovery = options?.recovery === true;
      // A writer read still owed after a transient failure outranks every
      // later trigger, so no replica can answer it first.
      const strong =
        options?.strong === true ||
        options?.consistency === "strong" ||
        owedStrong;
      if (refresh && !refreshSignal?.aborted) {
        // A replica-backed refresh can predate the write a strong one
        // checks; retire it instead of joining it.
        if (strong && !refreshStrong && !options?.trailing)
          refreshController?.abort();
        else {
          if (!options?.trailing) return refresh;
          // The pending read may predate this call.
          if (strong) trailingStrong = true;
          if (!caller) trailingOwned = true;
          if (!trailing) {
            const started = epoch;
            const next: Promise<void> = refresh.then(() => {
              // A clear retired this read; its shared state is a newer one's.
              if (trailing !== next || started !== epoch) return;
              trailing = undefined;
              const strong = trailingStrong;
              const owned = trailingOwned;
              trailingStrong = false;
              trailingOwned = false;
              return capability.refreshVisibility(
                owned ? undefined : caller,
                strong ? { strong } : undefined,
              );
            });
            trailing = next;
          }
          return trailing;
        }
      }
      if (
        options?.ifStale &&
        !owedStrong &&
        snapshot.status === "ready" &&
        refreshedAt !== undefined &&
        Date.now() - refreshedAt < FRESH_FOR
      )
        return Promise.resolve();
      const started = epoch;
      const controller = new AbortController();
      refreshController = controller;
      const signal = AbortSignal.any([
        controller.signal,
        ...(caller ? [caller] : []),
      ]);
      refreshSignal = signal;
      refreshStrong = strong;
      emit({ status: "loading", hidden: snapshot.hidden });
      // A transient exhaustion is marked `transient`, so session recovery
      // retries it, one read at a time, and on reconnect; other errors wait
      // for the person. A read retired by another channel's access change
      // (`cancelled`) retries within the same budget.
      const operation = retryRead(
        async () => {
          await owned({ caller: signal }, (signal) =>
            readVisibility(
              signal,
              strong,
              recovery ? "background" : "foreground",
            ),
          );
          if (started === epoch) {
            refreshedAt = Date.now();
            if (strong) owedStrong = false;
          }
        },
        signal,
        recovery ? () => false : isTransientFailure,
      )
        .catch((error: unknown) => {
          if (started === epoch && !closed && refresh === operation) {
            if (strong && !signal.aborted && isTransientFailure(error))
              owedStrong = true;
            emit({
              status: signal.aborted
                ? visibility
                  ? "ready"
                  : "idle"
                : "error",
              hidden: snapshot.hidden,
              ...(!signal.aborted
                ? {
                    error:
                      error instanceof Error ? error.message : String(error),
                    ...(isTransientFailure(error) && {
                      transient: true as const,
                    }),
                  }
                : {}),
            });
          }
        })
        .finally(() => {
          if (refresh === operation) {
            refresh = undefined;
            refreshController = undefined;
          }
        });
      refresh = operation;
      return operation;
    },
    async load(
      value: string,
      caller?: AbortSignal,
      records?: readonly RelayEvent[],
    ) {
      const id = lifecycleChannelId(value);
      return owned({ id, caller }, (signal) =>
        retryRead(
          () => reread(signal, () => load(id, signal, "any", records, true)),
          signal,
        ),
      );
    },
    async run(
      action: ChannelLifecycleCommand,
      value: string,
      caller?: AbortSignal,
      active?: () => boolean,
    ) {
      if (!available || !writer)
        throw new Error("Channel actions are unavailable on this connection");
      if (busy) throw new Error("Another channel action is still in progress");
      const id = lifecycleChannelId(value);
      busy = true;
      const scope: Scope = { id, caller };
      try {
        // biome-ignore lint/suspicious/noConfusingVoidType: As run's result: a finished command returns nothing.
        return await owned<void | "requested">(scope, async (signal) => {
          // Joining starts from a nonmember preview, so membership-based
          // settings cannot authorize it. Fresh signed metadata must still
          // say public. A roster entry never skips the send: a viewer-scoped
          // read can return an outgoing authority's handoff that still lists
          // the viewer while the next authority's list no longer does. The
          // relay decides (a join from someone already listed is a no-op
          // `OK`), and the readback confirms.
          const joined = async () => {
            const metadata = await read([39000], id, signal);
            const channel = lifecycleRecord(metadata, 39000, id, relayAuthor);
            if (
              !channel ||
              !openMetadata(channel) ||
              exactLifecycleTag(channel, "archived") === "true"
            )
              throw new Error("This conversation can’t be joined right now.");
            // The metadata may say the channel handed off: applying it makes
            // the readback follow the change to the signer now in charge.
            acceptDiscovery([channel]);
            return false;
          };
          // The relay accepts the auto-join flag only from community owners
          // and admins, a role the channel's own records cannot show. Check
          // what signed metadata can: an active public stream channel.
          const flaggable = async () => {
            assertAccess(id);
            const metadata = await read([39000], id, signal);
            assertAccess(id);
            const channel = lifecycleRecord(metadata, 39000, id, relayAuthor);
            if (
              !channel ||
              !openMetadata(channel) ||
              exactLifecycleTag(channel, "archived") === "true" ||
              channelTypeTag(channel) !== "stream"
            )
              throw new Error(
                "Only active public channels can auto-join new members.",
              );
            return false;
          };
          const authorize = async () => {
            if (action === "join") return joined();
            if (action === "auto-join-on" || action === "auto-join-off")
              return flaggable();
            // Read the writer: a refusal that sends the viewer to Refresh
            // channels must not come from a replica older than that refresh.
            const settings = await load(
              id,
              signal,
              action === "archive" ||
                action === "unarchive" ||
                action === "delete"
                ? action
                : false,
              undefined,
              true,
            );
            if (settings.deleteUnavailable)
              throw new Error(
                `${action === "delete" ? "Delete" : "Archive"} check unavailable. Try again.`,
              );
            const permitted = {
              archive: settings.canArchive,
              unarchive: settings.canUnarchive,
              delete: settings.canDelete,
              leave: settings.canLeave,
              hide: settings.canHide,
            }[action];
            if (!permitted)
              throw action === "leave" && settings.leaveReason
                ? new Error(settings.leaveReason)
                : new ChannelLifecycleStale(
                    "This action is no longer permitted. Refresh channels to see what you can do now.",
                  );
          };
          if (await authorize()) return;
          const fresh = lifecycleTemplate(action, id);
          const template = {
            ...fresh,
            created_at: Math.max(fresh.created_at, (issued.get(id) ?? -1) + 1),
          };
          issued.set(id, template.created_at);
          const signed = await writer.sign(structuredClone(template), signal);
          signal.throwIfAborted();
          if (
            signed.pubkey !== viewer ||
            signed.kind !== template.kind ||
            signed.created_at !== template.created_at ||
            signed.content !== template.content ||
            JSON.stringify(signed.tags) !== JSON.stringify(template.tags) ||
            getEventHash(signed) !== signed.id
          )
            throw new Error("Signer changed the channel lifecycle command");
          if (await authorize()) return;
          signal.throwIfAborted();
          if (active?.() === false)
            throw new DOMException("Channel action cancelled", "AbortError");
          scope.published = true;
          const receipt = await writer.publish(signed, signal);
          // NIP-MA: stored for the channel's membership authority to decide.
          // Nothing changed, so there is nothing to read back.
          if (pendingReceipt(receipt)) return "requested";
          // The relay took a leave directly: no join is waiting.
          if (action === "leave") joins.forget(id);
          // An accepted write may precede its relay-owned side effects. Do not
          // optimistically revoke membership or confuse a failed read with absence.
          for (const delay of [0, 250, 750, 1500]) {
            signal.throwIfAborted();
            if (delay)
              await new Promise<void>((resolve, reject) => {
                const abort = () => {
                  clearTimeout(timer);
                  reject(signal.reason);
                };
                const timer = setTimeout(() => {
                  signal.removeEventListener("abort", abort);
                  resolve();
                }, delay);
                signal.addEventListener("abort", abort, { once: true });
              });
            if (action === "hide") {
              const hidden = await reread(signal, () =>
                readVisibility(signal, true),
              );
              if (hidden.includes(id)) return;
            } else if (action === "join") {
              // Decided from the relay's current lists, never a held one. The
              // writer's metadata comes first and is applied, so a handoff
              // this session missed (a replica can lag it, and a held list
              // still names the viewer) is followed to the signer now in
              // charge. The lists are then read without `#p`: the outgoing
              // authority's retained list can name the viewer after the next
              // authority's newer one dropped them, and a viewer-scoped read
              // returns only the former. The newest list is applied, an
              // omission included, and decides. The signer lookup can share a
              // read the session retires too, so it is part of the
              // confirmation, not a step before it. A handoff still being
              // followed is no answer yet: the next check asks again.
              const answer = await reread(signal, async () => {
                if (held) {
                  const metadata = await read([39000], id, signal, false, true);
                  const channel = lifecycleRecord(
                    metadata,
                    39000,
                    id,
                    relayAuthor,
                  );
                  if (channel) acceptDiscovery([channel]);
                }
                const asked = rosterAuthors
                  ? await rosterAuthors(id, signal)
                  : [relayAuthor];
                return [
                  asked,
                  await read(
                    [39002],
                    id,
                    signal,
                    false,
                    true,
                    "foreground",
                    asked,
                  ),
                ] as const;
              }).catch((error: unknown) => {
                if (membershipUnconfirmed(error)) return undefined;
                throw error;
              });
              if (!answer) continue;
              const [authors, events] = answer;
              const roster = newestRoster(events, id, authors);
              if (roster) {
                acceptDiscovery([roster]);
                const taken = held ? settledRoster(held, id) : roster;
                if (taken && hasTag(taken, "p", viewer)) return;
              }
            } else if (action === "leave" && confirmLeft) {
              // A viewer-scoped answer from one signer says nothing once an
              // upgrade or handoff the session hasn't seen restored the
              // viewer, and removal revokes access and deletes saved state.
              // The viewer is gone only when discovery, settled on the
              // channel's current signer, holds a roster that omits them.
              if (await reread(signal, () => confirmLeft(id, signal))) {
                removed(id);
                for (const listener of removalListeners) listener(id);
                return;
              }
            } else {
              const kind = action === "leave" ? 39002 : 39000;
              const authors =
                action === "leave" && rosterAuthors
                  ? await rosterAuthors(id, signal)
                  : [relayAuthor];
              const events = await reread(signal, () =>
                read(
                  [kind],
                  id,
                  signal,
                  action === "leave",
                  true,
                  "foreground",
                  authors,
                ),
              );
              const record =
                kind === 39002
                  ? newestRoster(events, id, authors)
                  : lifecycleRecord(events, kind, id, relayAuthor);
              if (action === "auto-join-on" || action === "auto-join-off") {
                // Readback is the bare effective-state tag, not the written value.
                if (
                  record &&
                  record.tags.some(([key]) => key === "auto_join") ===
                    (action === "auto-join-on")
                ) {
                  acceptDiscovery([record]);
                  return;
                }
              } else if (action === "archive" || action === "unarchive") {
                const archived =
                  record && exactLifecycleTag(record, "archived");
                // The relay omits the archived tag on active channels. Absence
                // of the whole record is never evidence of restoration.
                if (
                  record &&
                  (action === "archive"
                    ? archived === "true"
                    : archived === undefined || archived === "false")
                ) {
                  acceptDiscovery([record]);
                  return;
                }
              } else if (!record) {
                removed(id);
                if (action === "delete") deleted?.(id);
                for (const listener of removalListeners) listener(id);
                return;
              }
            }
          }
          throw new Error(
            "The relay accepted the request, but the change is not confirmed.",
          );
        });
      } catch (error) {
        if (scope.published && !(error instanceof PublishRejected))
          throw new ChannelLifecycleUnconfirmed(error);
        throw error;
      } finally {
        busy = false;
      }
    },
  });
  return {
    capability,
    /** Discovery changed: a join the authority approved is no longer
     * requested or failed, so the viewer sees Join again, with no old error,
     * if they are later removed. */
    discovered() {
      joins.discovered();
    },
    /** Abort unpublished work on `ids` and id-less visibility reads; without
     * `ids`, all unpublished work. */
    cancel(ids?: readonly string[]) {
      // A channel-scoped invalidation retires a read, not the viewer's whole
      // refresh. Its cancellation can retry within the existing budget.
      if (!ids) refreshController?.abort();
      for (const [controller, { id, published }] of controllers)
        if (!published && (!ids || id === undefined || ids.includes(id)))
          controller.abort();
    },
    clear() {
      epoch++;
      refreshController?.abort();
      for (const controller of controllers.keys()) controller.abort();
      refresh = undefined;
      trailing = undefined;
      trailingStrong = false;
      trailingOwned = false;
      owedStrong = false;
      refreshedAt = undefined;
      visibility = undefined;
      joins.clear();
      emit({ status: "idle", hidden: freezeArray([]) });
    },
    dispose() {
      closed = true;
      epoch++;
      refreshController?.abort();
      for (const controller of controllers.keys()) controller.abort();
      listeners.clear();
      removalListeners.clear();
      joins.dispose();
    },
  };
}
