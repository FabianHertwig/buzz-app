import { viewerMember } from "../relay/membership";
import { agentUnavailable } from "../agents/choices";
import type { RelaySession } from "../relay/session";
import type { ChannelSummary } from "../relay/contracts";
import type {
  LocalEvents,
  MigrationAdmission,
  Outbox,
  OutboxRecovery,
  OutgoingEvent,
  RecoveryJournal,
} from "../relay/outbox";
import type { RelayEvent } from "../relay/events";
import {
  migrationBatchRecoveryPrefix,
  migrationSource,
} from "../relay/migration";

const keyPattern = /^[0-9a-f]{64}$/;

/** Channel types whose members may add people. A system channel's members
 * are its readers, for example the agents a plugin shares its records with. */
const expandable = new Set(["stream", "forum", "system"]);

/** The relay remains authoritative; never offer role changes. DMs grow
 * through `canAddToDirectMessage` instead. */
export function canAddMembers(
  session: {
    viewer?: string | undefined;
    outbox?: { supports(kind: number): boolean } | undefined;
  },
  channel?: ChannelSummary,
) {
  return !!(
    session.viewer &&
    session.outbox?.supports(9000) &&
    channel &&
    channel.viewerRole !== "guest" &&
    !channel.archived &&
    expandable.has(channel.channelType ?? "") &&
    (viewerMember(channel, session.viewer) ||
      (channel.readOnly && !channel.private && channel.joinRole !== "guest"))
  );
}

/** A DM member may add people and agents to it; the relay decides whether a
 * person joins this DM or a new one (see `directMessages.add`). The relay's
 * moderation DM only carries its notices, so no one is added to it. */
export function canAddToDirectMessage(
  session: {
    viewer?: string | undefined;
    relayAuthor?: string | undefined;
    directMessages: { available: boolean };
  },
  channel?: ChannelSummary,
) {
  return !!(
    session.viewer &&
    session.directMessages.available &&
    channel?.channelType === "dm" &&
    channel.viewerRole !== "guest" &&
    !channel.archived &&
    !channel.cached &&
    viewerMember(channel, session.viewer) &&
    (!session.relayAuthor ||
      (channel.members && !channel.members.includes(session.relayAuthor)))
  );
}

/** A session share adds only to this session. It never opens ordinary Members UI
 * or inherits parent-channel membership. */
export function canShareSoloChat(
  session: RelaySession,
  channel?: ChannelSummary,
) {
  return !!(
    session.viewer &&
    session.outbox?.supports(9000) &&
    channel?.channelType === "solo" &&
    !channel.readOnly &&
    !channel.cached &&
    !channel.archived &&
    viewerMember(channel, session.viewer)
  );
}

const channelOf = (session: RelaySession, channelId: string) =>
  session.channels.list().channels.find((item) => item.id === channelId) ??
  session.channels.get?.(channelId);

const knownAgent = (session: RelaySession, pubkey: string) =>
  session.agentChoices
    .snapshot()
    .identities.some((agent) => agent.pubkey === pubkey) ||
  !!session.profiles.snapshot().get(pubkey)?.isAgent;

/** An explicit Guest stays one; agents join as Bot. Solo sharing and
 * private-channel invitations grant participation explicitly, independently
 * of the admission default for public visitors. */
function additionRole(
  session: RelaySession,
  channelId: string,
  pubkey: string,
  soloParticipant: boolean,
  intent?: MemberAdditionIntent,
) {
  const current = channelOf(session, channelId);
  return intent?.role
    ? intent.role
    : knownAgent(session, pubkey)
      ? "bot"
      : soloParticipant ||
          (current?.visibility === "private" &&
            (current.channelType === "stream" ||
              current.channelType === "forum"))
        ? "member"
        : undefined;
}

/** Reuse the outbox's durable operation on retry, including an unknown result. */
function waitForAddition(outbox: LocalEvents, id: string, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    let stop = () => {};
    const finish = (error?: Error) => {
      stop();
      signal.removeEventListener("abort", cancelled);
      error ? reject(error) : resolve();
    };
    const cancelled = () =>
      finish(
        new Error(
          "Member addition interrupted. Reopen Members to check its status.",
        ),
      );
    const inspect = () => {
      const item = outbox.snapshot().find((entry) => entry.event.id === id);
      // Delivery alone is not membership confirmation. Always verify the roster next.
      if (!item || item.delivery === "accepted" || item.delivery === "seen")
        finish();
      else if (item.delivery !== "sending")
        finish(
          new Error(
            item.error ?? "Addition is not confirmed. Retry to check again.",
          ),
        );
    };
    stop = outbox.subscribe(inspect);
    signal.addEventListener("abort", cancelled, { once: true });
    if (signal.aborted) cancelled();
    else inspect();
  });
}

const additionLifetimeSeconds = 15 * 60;
/** A batch clears once each person it names is confirmed or has a single receipt. */
export const isBatchAddition = (item: OutgoingEvent) =>
  !!item.recovery?.key.startsWith(migrationBatchRecoveryPrefix);
const batchOrigin = (item: OutgoingEvent) =>
  item.recovery?.value === "1" ? item.event.id : item.recovery?.value;

function renewableBatchFor(
  candidates: readonly OutgoingEvent[],
  canReplace: (item: OutgoingEvent) => boolean,
) {
  const eligible = candidates.filter(canReplace);
  return eligible.find((item) => item.recovery?.value !== "1") ?? eligible[0];
}

function canReplaceBatch(
  item: OutgoingEvent,
  recipients: readonly string[],
  members: readonly string[] | undefined,
) {
  const people = item.event.tags.filter(([tag]) => tag === "p");
  if (
    people.some(
      ([, key]) =>
        !key || (!members?.includes(key) && !recipients.includes(key)),
    )
  )
    return false;
  // The channel lock excludes active sends from other windows. A saved
  // sending receipt can be interrupted, so use the fresh roster to narrow it.
  if (people.some(([, key]) => key && !recipients.includes(key))) return true;
  return (
    (!item.signed ||
      item.delivery === "failed" ||
      item.delivery === "unknown" ||
      item.delivery === "sending") &&
    item.event.created_at <
      Math.floor(Date.now() / 1000) - additionLifetimeSeconds
  );
}

export type MemberAdditionIntent = {
  id?: string;
  confirmed?: boolean;
  dismissed?: boolean;
  /** Adds the person as a guest, who can read but not post. */
  role?: "guest";
  /** Outbox recovery is not an explicit request to re-invite a removed member. */
  retry?: true;
  migration?: string | undefined;
  batchReceipt?: string | undefined;
};

/** Require the original batch's ownership before admitting a retry. */
async function withMigrationBatch<T extends string | undefined>(
  outbox: Outbox,
  journal: RecoveryJournal | undefined,
  id: string,
  migration: string | undefined,
  channelId: string,
  recipients: readonly string[],
  start: () => T | Promise<T>,
): Promise<T> {
  const batch =
    (await journal?.read())?.find((item) => item.event.id === id) ??
    outbox.snapshot().find((item) => item.event.id === id);
  if (
    !journal ||
    !batch?.recovery ||
    !isBatchAddition(batch) ||
    batch.acknowledged ||
    batch.event.kind !== 9000 ||
    migration === undefined ||
    migrationSource(batch.event.tags) !== migration ||
    !batch.event.tags.some(
      ([tag, value]) => tag === "h" && value === channelId,
    ) ||
    !recipients.every((key) =>
      batch.event.tags.some(([tag, value]) => tag === "p" && value === key),
    ) ||
    !outbox.withRecovery
  )
    throw new Error(
      "The original migration batch is unavailable. Refresh the Outbox before retrying.",
    );
  let operation!: T;
  await outbox.withRecovery(id, batch.recovery, async () => {
    operation = await start();
    await journal.flush();
  });
  return operation;
}

function withMemberMigration<T>(
  outbox: Outbox | undefined,
  channelId: string,
  migration: string | undefined,
  run: (journal?: RecoveryJournal) => Promise<T>,
) {
  if (migration === undefined) return run();
  const lock = outbox?.withRecoveryJournal;
  if (!lock) throw new Error("Migration recovery is unavailable on this host.");
  return lock(`member-add:${channelId}`, run);
}

function sendNewAddition(
  outbox: Outbox,
  input: Parameters<Outbox["send"]>[0],
  recovery: OutboxRecovery,
  check: () => boolean,
  admission?: MigrationAdmission,
) {
  if (migrationSource(input.tags) === undefined)
    return outbox.send(input, recovery);
  if (!outbox.sendMigrationAddition)
    throw new Error("Migration admission is unavailable on this host.");
  return outbox.sendMigrationAddition(input, recovery, check, admission);
}

/** Explicit single-person intent. Membership truth and pending writes stay
 * session-owned. Whatever the outcome, settles the batches it may complete. */
export async function addChannelMember(
  session: RelaySession,
  channelId: string,
  pubkey: string,
  signal: AbortSignal,
  intent: MemberAdditionIntent = {},
  receipts?: LocalEvents,
  soloParticipant = false,
) {
  try {
    await withMemberMigration(
      session.outbox,
      channelId,
      intent.migration,
      (journal) =>
        addOneMember(
          session,
          channelId,
          pubkey,
          signal,
          intent,
          receipts,
          soloParticipant,
          journal,
        ),
    );
  } finally {
    await settleBatchAdditions(session, channelId);
  }
}

async function addOneMember(
  session: RelaySession,
  channelId: string,
  pubkey: string,
  signal: AbortSignal,
  intent: MemberAdditionIntent = {},
  receipts: LocalEvents | undefined = session.outbox,
  soloParticipant = false,
  sharedJournal?: RecoveryJournal,
  batchReceipt = intent.batchReceipt,
): Promise<void> {
  if (!keyPattern.test(pubkey))
    throw new Error("Choose a valid person or agent.");
  const channel = () => channelOf(session, channelId);
  const checkAccess = () => {
    signal.throwIfAborted();
    if (
      !(soloParticipant
        ? canShareSoloChat(session, channel())
        : canAddMembers(session, channel()))
    )
      throw new Error(
        "This channel cannot add members right now. Refresh and try again.",
      );
    if (agentUnavailable(session, pubkey))
      throw new Error(
        "Archived identities and agents being deleted cannot be added. Choose someone else.",
      );
  };
  checkAccess();
  const outbox = session.outbox;
  if (!outbox) throw new Error("Member additions are unavailable.");
  await outbox.ready();
  checkAccess();
  // This existing session operation verifies the connected relay's signed roster.
  const refreshMembership = () =>
    session.channelWrites.refreshMembership(channelId, {
      interactive:
        intent.migration === undefined ||
        intent.retry === true ||
        intent.batchReceipt !== undefined,
    });
  await refreshMembership();
  checkAccess();
  const journal = receipts ?? outbox;
  // Only a roster-confirmed prior addition may be superseded by explicit Add.
  const fresh =
    intent.dismissed ||
    (intent.confirmed && !channel()?.members?.includes(pubkey));
  const matchesTarget = (event: Pick<RelayEvent, "kind" | "tags">) =>
    event.kind === 9000 &&
    event.tags.some(([tag, value]) => tag === "h" && value === channelId) &&
    event.tags.some(([tag, value]) => tag === "p" && value === pubkey);
  const noRole = (event: Pick<RelayEvent, "tags">) =>
    !event.tags.some(([tag]) => tag === "role");
  let continuesBatch = batchReceipt !== undefined;
  let singletonBatch: OutgoingEvent | undefined;
  let renewable: OutgoingEvent | undefined;
  const canReplace = (item: OutgoingEvent) =>
    canReplaceBatch(item, [pubkey], channel()?.members);
  if (sharedJournal) {
    const records = await sharedJournal.read();
    if (!fresh) {
      const shared = records.find(
        (item) =>
          !item.acknowledged &&
          !isBatchAddition(item) &&
          matchesTarget(item.event),
      );
      if (shared && (!intent.id || shared.event.id === intent.id))
        sharedJournal.adopt(shared);
    }
    const batches = records.filter(
      (item) =>
        !item.acknowledged &&
        isBatchAddition(item) &&
        matchesTarget(item.event) &&
        migrationSource(item.event.tags) === intent.migration,
    );
    continuesBatch ||= batches.length > 0;
    const original = batches.find((item) => item.event.id === batchReceipt);
    const role = additionRole(
      session,
      channelId,
      pubkey,
      soloParticipant,
      intent,
    );
    const matching = batches.filter(
      (item) =>
        (batchReceipt === undefined ||
          (original && batchOrigin(item) === batchOrigin(original))) &&
        item.event.tags.find(([tag]) => tag === "role")?.[1] === role,
    );
    singletonBatch = matching.find(
      (item) => item.event.tags.filter(([tag]) => tag === "p").length === 1,
    );
    renewable = renewableBatchFor(matching, canReplace);
  }
  const saved = journal.snapshot();
  const pending = fresh
    ? undefined
    : (saved.find((item) =>
        intent.id
          ? item.event.id === intent.id
          : !item.acknowledged &&
            !isBatchAddition(item) &&
            matchesTarget(item.event),
      ) ??
      // Keep a resolved legacy Guest outcome actionable after restart.
      (soloParticipant && channel()?.members?.includes(pubkey)
        ? saved.find(
            (item) =>
              item.acknowledged &&
              !isBatchAddition(item) &&
              matchesTarget(item.event) &&
              noRole(item.event),
          )
        : undefined));
  // A saved addition finishes only with the role this one asks for.
  const savedRole = pending?.event.tags.find(([tag]) => tag === "role")?.[1];
  const sameRole = intent.role
    ? savedRole === intent.role
    : savedRole === undefined || savedRole === "bot" || savedRole === "member";

  const recovery = { key: `member-add:${channelId}:${pubkey}`, value: "1" };
  // A saved share may finish its exact Bot grant; it cannot authorize a new one.
  const recoveringSoloAgent =
    pending &&
    !pending.acknowledged &&
    !pending.guarded &&
    pending.recovery?.key === recovery.key &&
    pending.event.tags.some(
      ([tag, value]) => tag === "role" && value === "bot",
    );
  const check = () => {
    checkAccess();
    if (soloParticipant && !recoveringSoloAgent && knownAgent(session, pubkey))
      throw new Error(
        "Add agents by tagging them in the chat composer instead.",
      );
  };
  check();
  // A completed or missing receipt is not permission for Retry to create a grant.
  if (intent.retry && !pending) return;
  if (
    pending &&
    migrationSource(pending.event.tags) !== intent.migration &&
    !channel()?.members?.includes(pubkey)
  )
    throw new Error(
      "This member has an addition with a different migration source in Outbox. Retry it there or remove it once it shows Not sent.",
    );
  const confirmAddition = async (id: string) => {
    intent.id = id;
    intent.dismissed = false;
    intent.confirmed = false;
    await waitForAddition(journal, id, signal);
    check();
    await refreshMembership();
    check();
    if (!channel()?.members?.includes(pubkey))
      throw new Error(
        "Addition is not confirmed in the member list yet. Retry to check again.",
      );
    await outbox.acknowledge(id);
    check();
    intent.confirmed = true;
  };
  if (pending?.guarded && !channel()?.members?.includes(pubkey))
    throw new Error(
      "Retry this invitation from the agent’s profile so its eligibility can be checked.",
    );
  const expired =
    pending?.delivery === "failed" &&
    Date.now() / 1000 - pending.event.created_at >= additionLifetimeSeconds;
  // The relay refuses an expired event, so an explicit Add replaces it.
  // Unapplied legacy invitations are retired with their own replacement below.
  if (
    expired &&
    !intent.retry &&
    !pending.acknowledged &&
    !(soloParticipant && noRole(pending.event))
  ) {
    await outbox.dismiss(pending.event.id);
    check();
    if (journal.snapshot().some((item) => item.event.id === pending.event.id))
      throw new Error(
        "This addition is still in progress. Try again when it finishes.",
      );
    intent.dismissed = true;
    return addOneMember(
      session,
      channelId,
      pubkey,
      signal,
      intent,
      receipts,
      soloParticipant,
      sharedJournal,
      batchReceipt,
    );
  }
  if (soloParticipant && pending && noRole(pending.event))
    intent.id = pending.event.id;
  if (pending && !sameRole && !channel()?.members?.includes(pubkey))
    throw new Error(
      "This member is already being added with another role. Wait for it to finish, or add them with that role to retry it, then try again.",
    );

  if (pending && !pending.acknowledged)
    await outbox.recover(pending.event.id, recovery);
  check();
  if (soloParticipant && pending && noRole(pending.event)) {
    if (!channel()?.members?.includes(pubkey)) {
      let replacement: string | undefined;
      let recorded = false;
      await outbox.acknowledge(
        pending.event.id,
        async (event) => {
          check();
          recorded = await session.channelWrites.additionRecorded(
            event,
            signal,
          );
          // Finish the fresh membership check while the original is recoverable.
          await refreshMembership();
          check();
          return recorded ? "recorded" : undefined;
        },
        {
          input: () => {
            check();
            if (
              channel()?.members?.includes(pubkey) ||
              (intent.retry && recorded)
            )
              return undefined;
            return invitation();
          },
          queued: (id) => {
            replacement = id;
          },
        },
      );
      if (replacement) return confirmAddition(replacement);
      check();
      intent.confirmed = true;
      // Retiring a recorded command must not fall through to a new grant.
      if (intent.retry && recorded && !channel()?.members?.includes(pubkey))
        return;
      // A joined target still needs role reconciliation; never overwrite a Guest.
      return addOneMember(
        session,
        channelId,
        pubkey,
        signal,
        intent,
        receipts,
        soloParticipant,
      );
    }
    await session.memberAdministration.refresh(channelId);
    check();
    const verified = session.memberAdministration.snapshot(channelId);
    const role = verified.authority.roles[pubkey];
    if (
      verified.status !== "ready" ||
      verified.operation?.status === "pending" ||
      !role ||
      role === "unknown"
    )
      throw new Error(
        "Current access could not be confirmed. Refresh members and roles before trying again.",
      );
    // Membership resolves the original command, even when its grant was Guest.
    // Do not promote a newer role or replay the old command after removal.
    if (role === "guest") {
      await outbox.acknowledge(pending.event.id);
      check();
      intent.confirmed = true;
      throw new Error(
        "This earlier invitation granted view-only access. To grant participation, remove them in People and invite them again.",
      );
    }
  }
  if (channel()?.members?.includes(pubkey)) {
    if (!intent.id && pending) intent.id = pending.event.id;
    if (pending) await outbox.acknowledge(pending.event.id);
    check();
    intent.confirmed = true;
    return;
  }
  if (!fresh && intent.id && !pending)
    throw new Error(
      "The original addition receipt is unavailable. Refresh membership before trying again.",
    );
  if (expired)
    throw new Error("This addition expired. Add them again to send a new one.");

  if (!pending && !fresh && singletonBatch) {
    // A one-person batch already has a receipt that fits. Continue it as a
    // batch so a replacement never needs a larger per-person recovery key.
    const confirmed = await addMemberBatch(
      session,
      channelId,
      [pubkey],
      new Map([
        [
          pubkey,
          { ...intent, batchReceipt: batchReceipt ?? singletonBatch.event.id },
        ],
      ]),
      signal,
      soloParticipant,
      receipts,
      sharedJournal,
    );
    if (!confirmed.has(pubkey))
      throw new Error(
        "Addition is not confirmed in the member list yet. Retry to check again.",
      );
    intent.confirmed = true;
    return;
  }

  const send = () => {
    check();
    const predecessor = renewable;
    if (!pending)
      return sendNewAddition(
        outbox,
        invitation(),
        recovery,
        () => {
          check();
          return !channel()?.members?.includes(pubkey);
        },
        {
          continuesBatch,
          ...(predecessor && {
            renew: {
              id: predecessor.event.id,
              canReplace,
            },
          }),
        },
      );
    if (pending.delivery === "failed" || pending.delivery === "unknown")
      outbox.retry(pending.event.id);
    return pending.event.id;
  };
  const resume = async () => {
    if (!sharedJournal || !pending || pending.acknowledged) return send();
    const withRecovery = outbox.withRecovery;
    if (!withRecovery)
      throw new Error("Migration recovery is unavailable on this host.");
    const id = pending.event.id;
    await withRecovery(id, recovery, async () => {
      if (channel()?.members?.includes(pubkey))
        throw new Error("Membership changed during retry. Try again.");
      await send();
      return waitForAddition(journal, id, signal);
    });
    return id;
  };
  const predecessor = !pending ? renewable : undefined;
  const ownerId = predecessor?.event.id ?? batchReceipt;
  const withBatch = (
    id: string,
    start: () => string | undefined | Promise<string | undefined>,
  ) =>
    withMigrationBatch(
      outbox,
      sharedJournal,
      id,
      intent.migration,
      channelId,
      [pubkey],
      start,
    );
  if (batchReceipt !== undefined && batchReceipt !== ownerId)
    await withBatch(batchReceipt, () => undefined);
  const id =
    ownerId === undefined
      ? await resume()
      : await withBatch(ownerId, () => {
          if (channel()?.members?.includes(pubkey))
            throw new Error("Membership changed during retry. Try again.");
          if (predecessor) sharedJournal?.adopt(predecessor);
          return resume();
        });
  if (id === undefined) {
    intent.confirmed = true;
    return;
  }
  return confirmAddition(id);

  function invitation() {
    const role = additionRole(
      session,
      channelId,
      pubkey,
      soloParticipant,
      intent,
    );
    return {
      kind: 9000,
      content: "",
      tags: [
        ["h", channelId],
        ["p", pubkey],
        ...(role ? [["role", role]] : []),
        ...(intent.migration ? [["migration", intent.migration]] : []),
      ],
    };
  }
}

/** A batch is the only durable record of the people it names until each is
 * in the roster or has their own addition pending, so only then is it
 * acknowledged. Batches still sending are left to their own sender. */
export async function settleBatchAdditions(
  session: RelaySession,
  channelId: string,
) {
  const outbox = session.outbox;
  if (!outbox) return;
  const items = outbox
    .snapshot()
    .filter(
      (item) =>
        !item.acknowledged &&
        item.event.kind === 9000 &&
        item.event.tags.some(
          ([tag, value]) => tag === "h" && value === channelId,
        ),
    );
  const named = (item: OutgoingEvent) =>
    item.event.tags.flatMap(([tag, value]) =>
      tag === "p" && value ? [value] : [],
    );
  const members = new Set(channelOf(session, channelId)?.members);
  const singles = new Map<string | undefined, Set<string>>();
  for (const item of items) {
    if (isBatchAddition(item)) continue;
    const source = migrationSource(item.event.tags);
    const covered = singles.get(source) ?? new Set<string>();
    for (const key of named(item)) covered.add(key);
    singles.set(source, covered);
  }
  for (const item of items) {
    if (!isBatchAddition(item) || item.delivery === "sending") continue;
    const covered = singles.get(migrationSource(item.event.tags));
    if (named(item).every((key) => members.has(key) || covered?.has(key)))
      await outbox.acknowledge(item.event.id).catch(() => {});
  }
}

/** Most people one kind:9000 may name; see the relay's put-user handler. */
const batchLimit = 100;

/**
 * Adds people missing from a channel with one kind:9000 per role and at most
 * 100 people, then reads the roster once. Returns everyone it shows, including
 * people already there. A relay without batch support adds only the first
 * person each event names. Ordinary additions are best effort. For a
 * migration, a failed send or roster read stops the batch without fallback.
 * Everyone not returned is left to `addChannelMember`, which also says
 * why they failed, as is anyone with an earlier single addition pending, so a
 * stale role is never resent. A labeled batch can reuse an unresolved receipt
 * for the same role and recipients after a fresh roster check. A batch stays
 * in Outbox until everyone it names is settled.
 */
export async function addChannelMembersAtOnce(
  session: RelaySession,
  channelId: string,
  people: readonly string[],
  intents: ReadonlyMap<string, MemberAdditionIntent>,
  signal: AbortSignal,
  soloParticipant = false,
  /** Receipts the single addition reads, including resolved ones. */
  receipts?: LocalEvents,
): Promise<ReadonlySet<string>> {
  const { migration } = intents.values().next().value ?? {};
  return withMemberMigration(session.outbox, channelId, migration, (journal) =>
    addMemberBatch(
      session,
      channelId,
      people,
      intents,
      signal,
      soloParticipant,
      receipts,
      journal,
    ),
  );
}

async function addMemberBatch(
  session: RelaySession,
  channelId: string,
  people: readonly string[],
  intents: ReadonlyMap<string, MemberAdditionIntent>,
  signal: AbortSignal,
  soloParticipant: boolean,
  receipts: LocalEvents | undefined,
  sharedJournal?: RecoveryJournal,
): Promise<ReadonlySet<string>> {
  const confirmed = new Set<string>();
  const outbox = session.outbox;
  const { migration, batchReceipt } = intents.values().next().value ?? {};
  const recoveringSingleton = people.length === 1 && batchReceipt !== undefined;
  if (!outbox || (people.length < 2 && !recoveringSingleton)) return confirmed;
  const allowed = () =>
    soloParticipant
      ? canShareSoloChat(session, channelOf(session, channelId))
      : canAddMembers(session, channelOf(session, channelId));
  const attempt = async <T>(work: () => T | Promise<T>) => {
    try {
      return await work();
    } catch (error) {
      signal.throwIfAborted();
      if (migration !== undefined) throw error;
      return undefined;
    }
  };
  // Restored receipts count, so read them only once the outbox has loaded.
  const loaded = await attempt(async () => {
    await outbox.ready();
    return true;
  });
  if (!loaded) return confirmed;
  const singles = (
    sharedJournal ? await sharedJournal.read() : (receipts ?? outbox).snapshot()
  ).filter(
    (item) =>
      !isBatchAddition(item) &&
      item.event.kind === 9000 &&
      item.event.tags.some(
        ([tag, value]) => tag === "h" && value === channelId,
      ),
  );
  const named = (items: readonly OutgoingEvent[]) =>
    new Set(
      items.flatMap(({ event }) =>
        event.tags.flatMap(([tag, value]) => (tag === "p" ? [value] : [])),
      ),
    );
  const pending = named(singles.filter((item) => !item.acknowledged));
  // A Solo chat's resolved no-role invitation may have granted Guest, which
  // only the single addition reconciles and reports.
  const legacy = soloParticipant
    ? named(
        singles.filter(
          (item) =>
            item.acknowledged &&
            !item.event.tags.some(([tag]) => tag === "role"),
        ),
      )
    : new Set<string>();
  // Anyone with a single addition pending, or whom one would refuse, stays
  // with it: it alone may resume that write, and it reports why. Retry only
  // finishes an existing receipt, so it never joins a batch.
  const eligible = people.filter(
    (key) =>
      keyPattern.test(key) &&
      !intents.get(key)?.id &&
      !intents.get(key)?.retry &&
      !pending.has(key) &&
      !legacy.has(key) &&
      !agentUnavailable(session, key) &&
      // A Solo chat's agents keep their own receipts, so a recovering share
      // can finish its exact Bot grant.
      !(soloParticipant && knownAgent(session, key)),
  );
  if (!eligible.length || (eligible.length < 2 && !recoveringSingleton))
    return confirmed;
  const refreshMembership = () =>
    session.channelWrites.refreshMembership(channelId, {
      interactive: migration === undefined || batchReceipt !== undefined,
    });
  const before = allowed() ? await attempt(refreshMembership) : undefined;
  signal.throwIfAborted();
  if (!before || !allowed()) return confirmed;
  const groups = new Map<string | undefined, string[]>();
  for (const key of eligible)
    if (!before.members?.includes(key)) {
      const role = additionRole(
        session,
        channelId,
        key,
        soloParticipant,
        intents.get(key),
      );
      groups.set(role, [...(groups.get(role) ?? []), key]);
    }
  const sendBatch = (
    role: string | undefined,
    recipients: readonly string[],
    receipt: string | undefined,
    continueFromReceipt: () => void,
  ) => {
    const checkRecipients = () => {
      signal.throwIfAborted();
      const members = channelOf(session, channelId)?.members;
      if (
        !allowed() ||
        recipients.some(
          (key) => agentUnavailable(session, key) || members?.includes(key),
        )
      )
        throw new Error("Membership changed before the addition. Try again.");
      return true;
    };
    return attempt(async () => {
      let origin: string | undefined;
      let matchingBatch: OutgoingEvent | undefined;
      let renewableBatch: OutgoingEvent | undefined;
      const canReplace = (item: OutgoingEvent) =>
        canReplaceBatch(
          item,
          recipients,
          channelOf(session, channelId)?.members,
        );
      if (sharedJournal) {
        const records = await sharedJournal.read();
        const original =
          receipt === undefined
            ? undefined
            : (records.find((item) => item.event.id === receipt) ??
              outbox.snapshot().find((item) => item.event.id === receipt));
        if (
          receipt !== undefined &&
          (!original || !isBatchAddition(original) || original.acknowledged)
        )
          throw new Error(
            "The original migration batch is unavailable. Refresh the Outbox before retrying.",
          );
        origin = original && batchOrigin(original);
        const matching = records.filter((item) => {
          if (
            item.event.kind !== 9000 ||
            (origin !== undefined && batchOrigin(item) !== origin) ||
            !isBatchAddition(item) ||
            item.acknowledged
          )
            return false;
          const { tags } = item.event;
          const people = new Set(
            tags.flatMap(([tag, key]) => (tag === "p" && key ? [key] : [])),
          );
          return (
            migrationSource(tags) === migration &&
            tags.some(([tag, value]) => tag === "h" && value === channelId) &&
            tags.find(([tag]) => tag === "role")?.[1] === role &&
            recipients.every((key) => people.has(key))
          );
        });
        const now = Date.now() / 1000;
        const replayable = matching.filter(
          (item) =>
            ["failed", "unknown", "sending"].includes(item.delivery) &&
            now - item.event.created_at < additionLifetimeSeconds &&
            new Set(
              item.event.tags.flatMap(([tag, key]) =>
                tag === "p" && key ? [key] : [],
              ),
            ).size === recipients.length,
        );
        const saved = replayable.find((item) => item.signed) ?? replayable[0];
        if (saved?.recovery) {
          const id = saved.event.id;
          const { withRecovery } = outbox;
          const { recovery } = saved;
          if (!withRecovery)
            throw new Error(
              "The original migration batch cannot be retried on this host.",
            );
          // The older receipt authorizes the selection. The smaller
          // batch owns its own delivery and has a separate lock.
          const target =
            receipt !== undefined && id !== receipt
              ? await withMigrationBatch(
                  outbox,
                  sharedJournal,
                  receipt,
                  migration,
                  channelId,
                  recipients,
                  () => id,
                )
              : id;
          await withRecovery(target, recovery, () => {
            checkRecipients();
            sharedJournal.adopt(saved);
            // Retry signs a restored unsigned receipt in its existing slot.
            outbox.retry(target);
            return waitForAddition(outbox, target, signal);
          });
          continueFromReceipt();
          return target;
        }
        matchingBatch = matching[0];
        renewableBatch = renewableBatchFor(matching, canReplace);
        const predecessor = renewableBatch ?? matchingBatch;
        if (origin === undefined && predecessor)
          origin = batchOrigin(predecessor);
      }
      const send = async () => {
        if (sharedJournal) checkRecipients();
        const renewable = renewableBatch;
        const id = await sendNewAddition(
          outbox,
          {
            kind: 9000,
            content: "",
            tags: [
              ["h", channelId],
              ...recipients.map((key) => ["p", key]),
              ...(role ? [["role", role]] : []),
              ...(migration ? [["migration", migration]] : []),
            ],
          },
          {
            key: `${migrationBatchRecoveryPrefix}${crypto.randomUUID()}`,
            value: origin ?? "1",
          },
          checkRecipients,
          {
            continuesBatch:
              receipt !== undefined || matchingBatch !== undefined,
            ...(renewable && {
              renew: {
                id: renewable.event.id,
                canReplace,
              },
            }),
          },
        );
        if (id && matchingBatch) continueFromReceipt();
        return id;
      };
      const predecessor = renewableBatch ?? matchingBatch;
      const ownerId =
        renewableBatch?.event.id ?? receipt ?? predecessor?.event.id;
      if (receipt !== undefined && ownerId !== receipt)
        await withMigrationBatch(
          outbox,
          sharedJournal,
          receipt,
          migration,
          channelId,
          recipients,
          () => undefined,
        );
      return ownerId === undefined
        ? send()
        : withMigrationBatch(
            outbox,
            sharedJournal,
            ownerId,
            migration,
            channelId,
            recipients,
            () => {
              if (renewableBatch) sharedJournal?.adopt(renewableBatch);
              return send();
            },
          );
    });
  };
  let sent = false;
  try {
    let roster: ChannelSummary | undefined = before;
    let dispatched = false;
    // A new one-person invitation goes to the single-addition path.
    if (recoveringSingleton || [...groups.values()].flat().length > 1)
      for (const [role, keys] of groups)
        for (let start = 0; start < keys.length; start += batchLimit) {
          // Each later write reads the roster again, so it never names someone
          // admitted meanwhile, whose role an explicit one would overwrite.
          if (dispatched) roster = await attempt(refreshMembership);
          if (!roster || !allowed()) break;
          let recipients = keys.slice(start, start + batchLimit).filter(
            (key) =>
              !roster?.members?.includes(key) &&
              // Archives may refresh during any read, as the single addition rechecks.
              !agentUnavailable(session, key),
          );
          if (!recipients.length) continue;
          dispatched = true;
          let receipt = batchReceipt;
          let continuing = false;
          while (recipients.length) {
            const id = await sendBatch(role, recipients, receipt, () => {
              continuing = true;
            });
            if (!id) break;
            sent = true;
            // For ordinary additions, a refusal or unknown result leaves the roster to decide.
            await attempt(() => waitForAddition(outbox, id, signal));
            if (!continuing) break;
            // The transferred receipt owns any remaining people. On a relay
            // that only adds the first, narrow that receipt after each signed roster.
            await sharedJournal?.flush();
            const current = await refreshMembership();
            if (!allowed())
              throw new Error(
                "Membership changed before the addition. Try again.",
              );
            const remaining = recipients.filter(
              (key) => !current.members?.includes(key),
            );
            if (remaining.length === recipients.length)
              throw new Error(
                "Addition is not confirmed in the member list yet. Retry to check again.",
              );
            const [last] = remaining;
            if (last && remaining.length === 1) {
              // Give the last invitation its normal single-person receipt so
              // Outbox can replay it exactly if publish fails.
              await addOneMember(
                session,
                channelId,
                last,
                signal,
                intents.get(last) ?? { migration },
                receipts,
                soloParticipant,
                sharedJournal,
                id,
              );
              break;
            }
            recipients = remaining;
            receipt = id;
          }
        }
    const after = sent ? await attempt(refreshMembership) : before;
    for (const key of eligible)
      if (after?.members?.includes(key)) confirmed.add(key);
    return confirmed;
  } finally {
    await settleBatchAdditions(session, channelId);
  }
}
