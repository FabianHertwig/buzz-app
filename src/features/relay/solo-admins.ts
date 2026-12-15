import { getEventHash } from "nostr-tools";
import { attestedOwner } from "../agents/owner-attestation";
import { hasEventProof, type RelayEvent } from "./events";
import type { ProfileQueries } from "./profile-directory";
import { memberAdministrationTemplate } from "../channel-members/administration-protocol";
import type { OutboxRecovery, OutgoingEvent } from "./outbox";
import type { RelayReader } from "./reader";
import type { RelayWriter } from "./transport";

export const soloAdminKey = (channel: string) =>
  `solo-initial-admins:${channel}`;

/** A verified head is authority only while it remains the directory's head.
 * An evicted head is unknown, not revoked. */
export async function soloAgentOwnership(
  profiles: Pick<ProfileQueries, "event"> | undefined,
  viewer: string | undefined,
  key: string,
): Promise<() => boolean> {
  const head = profiles?.event?.(key);
  const owned = !!(
    viewer &&
    head &&
    hasEventProof(head) &&
    head.kind === 0 &&
    head.pubkey === key &&
    (await attestedOwner(head)) === viewer
  );
  return () => {
    const current = profiles?.event?.(key);
    if (owned && !current)
      throw new Error(
        "An opening agent's profile is unavailable. Retry the opening message.",
      );
    return owned && current?.id === head?.id;
  };
}

/** Library inclusion is discovery, never authority to grant chat Admin. */
export async function ownedSoloAgents(
  profiles: Pick<ProfileQueries, "ensure" | "event"> | undefined,
  viewer: string | undefined,
  keys: readonly string[],
): Promise<ReadonlySet<string>> {
  const owned = new Set<string>();
  if (!profiles || !viewer || !keys.length) return owned;
  const unique = [...new Set(keys)];
  await profiles.ensure(unique);
  await Promise.all(
    unique.map(async (key) => {
      if ((await soloAgentOwnership(profiles, viewer, key))()) owned.add(key);
    }),
  );
  return new Set(unique.filter((key) => owned.has(key)));
}

/** Local recovery only; the relay still receives an ordinary channel create. */
export function soloAdminRecovery(
  channel: string,
  members: readonly string[],
  admins: readonly string[] = [],
): OutboxRecovery | undefined {
  if (!admins.length) return;
  const unique = [...new Set(admins)];
  if (
    unique.length > 32 ||
    unique.some((key) => !/^[0-9a-f]{64}$/.test(key) || !members.includes(key))
  )
    throw new Error("Opening admins must be initial chat agents.");
  return { key: soloAdminKey(channel), value: JSON.stringify(unique) };
}

/** Recognize a saved setup independently of its delivery state. */
export function soloAdminSetup(item: OutgoingEvent) {
  try {
    return readSoloAdminSetup(item);
  } catch {
    return;
  }
}

function readSoloAdminSetup(item: OutgoingEvent) {
  const create = item.event;
  const channel = create.tags.find(([tag]) => tag === "h")?.[1];
  if (
    create.kind !== 9007 ||
    !channel ||
    item.recovery?.key !== soloAdminKey(channel)
  )
    return;
  const admins: unknown = JSON.parse(item.recovery.value);
  if (
    Array.isArray(admins) &&
    admins.length > 0 &&
    admins.every(
      (key): key is string => typeof key === "string" && key !== create.pubkey,
    ) &&
    soloAdminRecovery(
      channel,
      create.tags.flatMap(([tag, key]) => (tag === "p" && key ? [key] : [])),
      admins,
    )?.value === item.recovery.value
  )
    return { channel, admins, recovery: item.recovery };
}

/** Grants reuse the create's timestamp, so none is sent once it is 15
 * minutes old. */
export const soloAdminSetupExpired = (create: { created_at: number }) =>
  Date.now() / 1000 - create.created_at >= 15 * 60;

/** Setup can no longer grant this agent, so it keeps its current role. */
class GrantSkipped extends Error {}

/** A verified profile was replaced mid-grant, which a same-owner edit also
 * does, so the grant restarts from a fresh read. */
class OwnershipChanged extends Error {}

/** Reconstruct the exact same promotions after interruption. Their timestamp
 * and channel come from the saved create, so retries never invent a new grant
 * that could undo a later demotion or removal. A grant that can no longer be
 * made is skipped. Any other failure leaves setup for a retry, until it
 * expires. */
export async function promoteSoloAdmins(
  creation: OutgoingEvent,
  writer: Omit<RelayWriter, "publish"> & {
    publish(
      event: RelayEvent,
      signal: AbortSignal,
      checkOwnership: () => void,
    ): Promise<unknown>;
  },
  reader: RelayReader,
  relayAuthor: string,
  signal: AbortSignal,
  owned?: (
    key: string,
    targets: readonly string[],
    evidence: readonly RelayEvent[],
  ) => Promise<() => boolean>,
) {
  const create = creation.event;
  const setup = readSoloAdminSetup(creation);
  if (!setup) throw new Error("The saved chat admin setup is invalid.");
  const { channel, admins } = setup;
  const read = (filters: Parameters<RelayReader["read"]>[0]) =>
    reader.read(filters, { signal, fresh: true, priority: "foreground" });
  for (const admin of admins) {
    for (let attempt = 1; ; attempt++) {
      signal.throwIfAborted();
      try {
        await promote(admin);
      } catch (error) {
        if (error instanceof OwnershipChanged && attempt < 3) continue;
        if (!(error instanceof GrantSkipped)) throw error;
        console.warn("Opening agent keeps its current role", admin, error);
      }
      break;
    }
  }
  async function promote(admin: string) {
    const template = {
      ...memberAdministrationTemplate(channel, create.pubkey, {
        pubkey: admin,
        expectedRole: "member",
        role: "admin",
      }),
      created_at: create.created_at,
    };
    const id = getEventHash({ ...template, pubkey: create.pubkey });
    const receipt = {
      kinds: [9000],
      ids: [id],
      authors: [create.pubkey],
      limit: 1,
      consistency: "strong",
    } as const;
    const recorded = (events: readonly RelayEvent[]) =>
      events.some((event) => event.id === id && event.pubkey === create.pubkey);
    // An expired grant is never sent, so whether it was recorded no longer
    // matters and a failed lookup cannot block the chat.
    if (soloAdminSetupExpired(create)) return;
    // A recorded grant remains complete even when its recipient was demoted.
    // Ask the writer once for this target's receipt, current profile and
    // roster. Keep the post-publish confirmation and the next agent's
    // preflight separate so neither can use pre-grant evidence.
    const evidence = await read([
      receipt,
      { kinds: [0], authors: [admin], limit: 1, consistency: "strong" },
      {
        kinds: [39002],
        authors: [relayAuthor],
        "#d": [channel],
        limit: 1,
        consistency: "strong",
      },
    ]);
    if (recorded(evidence)) return;
    const ownership = await owned?.(admin, admins, evidence);
    if (!ownership?.())
      throw new GrantSkipped(
        "An opening agent is not verified as owned by the chat creator.",
      );
    const checkOwnership = () => {
      if (!ownership())
        throw new OwnershipChanged(
          "An opening agent's profile changed. Retry the opening message.",
        );
    };
    const roster = evidence.find(
      (event) =>
        event.kind === 39002 &&
        event.pubkey === relayAuthor &&
        event.tags.some(([tag, value]) => tag === "d" && value === channel),
    );
    if (!roster)
      throw new Error(
        "The chat's member list is unavailable. Retry the opening message.",
      );
    const role = roster.tags.find(
      ([tag, key]) => tag === "p" && key === admin,
    )?.[3];
    if (!role || !["member", "bot", "admin"].includes(role))
      throw new GrantSkipped("An opening agent's access changed.");
    checkOwnership();
    const signed = await writer.sign(template, signal);
    signal.throwIfAborted();
    if (signed.id !== id || signed.pubkey !== create.pubkey)
      throw new Error("The signer changed the chat admin command.");
    try {
      checkOwnership();
      await writer.publish(signed, signal, checkOwnership);
    } catch (error) {
      // The relay refuses a grant that crossed expiry while it was prepared.
      if (soloAdminSetupExpired(create)) return;
      if (!recorded(await read([receipt]))) throw error;
    }
    // An OK alone is not proof of the requested role change.
    if (!recorded(await read([receipt])))
      throw new Error(
        "Chat admin setup is unconfirmed. Retry the opening message.",
      );
  }
}
