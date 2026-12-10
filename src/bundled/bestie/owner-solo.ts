import type { RelaySession } from "../../features/relay/session";
import { ChatNotStarted } from "../../features/relay/channel-writes";
import { wssOrigin } from "../../features/communities/destination";
import { rememberWelcomedChat } from "./chat";
import { soloVerdict } from "./solo-verdict";
import type { OwnerWelcome } from "./owner-welcome";

export const OWNER_SOLO_TITLE = "Getting started";

const running = new Map<
  string,
  { signal: AbortSignal; work: Promise<string | undefined> }
>();

/** Makes sure the Solo with `id` exists, starting it only when the relay and
 * this device's saved creates both lack it. A start another device or an
 * earlier run of this one already made is reopened, never made twice. */
async function ensureSolo(
  session: RelaySession,
  id: string,
  agent: string,
  signal: AbortSignal,
) {
  const resumed = session.channelWrites.resumeStart(id);
  if (resumed) return resumed;
  const exists = async () => {
    if (!session.channels.resolve)
      throw new Error("This connection cannot look up your chat.");
    await session.channels.resolve([id], { signal, consistency: "strong" });
    return !!session.channels.get?.(id);
  };
  if (await exists()) return;
  try {
    await session.channelWrites.start(
      id,
      OWNER_SOLO_TITLE,
      [agent],
      undefined,
      true,
    ).ready;
  } catch (reason) {
    if (!(reason instanceof ChatNotStarted) || !(await exists())) throw reason;
  }
}

/** Creates the owner's private Solo with their first `agent` before the
 * owner types, under the id the provider reserved, and has the provider greet
 * there. Resolves with that Solo's id once the provider holds the claim, and
 * with none when the provider has no Solo welcome or another agent is the
 * owner's first, so the DM welcome applies. Repeating it, after a failure, a
 * restart or on another device, reopens the same Solo. */
export function openOwnerSolo({
  session,
  scope,
  community,
  agent,
  welcome,
  signal,
}: {
  session: RelaySession;
  scope: string;
  community: string;
  agent: string;
  welcome: OwnerWelcome;
  signal: AbortSignal;
}): Promise<string | undefined> {
  const key = JSON.stringify([scope, agent]);
  const active = running.get(key);
  if (active && !active.signal.aborted) return active.work;
  const work = (async () => {
    const reservation = await welcome.reserveSolo?.({
      pubkey: agent,
      community: wssOrigin(community),
      signal,
    });
    if (reservation?.agent !== agent || !reservation.solo) return undefined;
    if (soloVerdict(scope, agent, reservation.solo) === "rejected")
      return undefined;
    await ensureSolo(session, reservation.solo, agent, signal);
    const claim = await welcome.enqueue({
      pubkey: agent,
      community: wssOrigin(community),
      solo: reservation.solo,
      signal,
    });
    if (claim.agent !== agent || claim.solo !== reservation.solo)
      return undefined;
    if (!rememberWelcomedChat(scope, agent, reservation.solo))
      throw new Error("Your chat couldn’t be saved on this device. Try again.");
    return reservation.solo;
  })().finally(() => {
    if (running.get(key)?.work === work) running.delete(key);
  });
  running.set(key, { signal, work });
  return work;
}

const sameMembers = (
  members: readonly string[] | undefined,
  expected: string[],
) =>
  !!members &&
  new Set(members).size === expected.length &&
  expected.every((key) => members.includes(key));

/** Whether `solo` is, right now, the private Solo the provider's claim names
 * for this owner and `agent`: the claim must say so, and a strong read of the
 * relay's roster must show exactly the two of them. Neither the remembered id
 * nor the cached list is trusted. A check that cannot be made throws. */
export async function verifyOwnerSolo({
  session,
  community,
  agent,
  solo,
  welcome,
  signal,
}: {
  session: RelaySession;
  community: string;
  agent: string;
  solo: string;
  welcome: OwnerWelcome;
  signal: AbortSignal;
}): Promise<boolean> {
  const claim = await welcome.claim({
    community: wssOrigin(community),
    signal,
  });
  if (claim?.agent !== agent || claim.solo !== solo) return false;
  if (
    !(await session.channels.refreshRoster?.(solo, {
      signal,
      consistency: "strong",
    }))
  )
    throw new Error("Buzz couldn’t confirm who is in this chat.");
  const channel = session.channels.get?.(solo);
  return (
    channel?.channelType === "solo" &&
    !!channel.private &&
    !channel.archived &&
    !!session.viewer &&
    sameMembers(channel.members, [session.viewer, agent])
  );
}
