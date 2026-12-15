import type { RelaySession } from "../../features/relay/session";
import { ChatNotStarted } from "../../features/relay/channel-writes";
import { wssOrigin } from "../../features/communities/destination";
import { rememberWelcomedChat } from "./chat";
import { soloVerdict } from "./solo-verdict";
import type {
  FirstGreeting,
  RemoteAgentType,
} from "../../features/agents/service";
import { readView, writeView } from "../../shared/view-state";

export type OwnerWelcome = NonNullable<RemoteAgentType["welcome"]>;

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

const plannedKey = (agent: string) => `bestie-first-solo.v1:${agent}`;
const GREETING_ASKS = 2;
const UNSAVED = "Your chat couldn’t be saved on this device. Try again.";
const NOT_READY = "Your chat with your agent isn’t ready yet. Try again.";

/** The id this device makes the owner's Solo with `agent` under, the same on
 * every retry here. Undefined when it can't be saved. */
function plannedSolo(scope: string, agent: string) {
  const saved = readView<unknown>(scope, plannedKey(agent), null);
  if (typeof saved === "string") return saved;
  const id = crypto.randomUUID();
  return writeView(scope, plannedKey(agent), id) ? id : undefined;
}

/** Opens the owner's private Solo with their first `agent`, where its
 * provider has it greet them once. The Solo the provider recorded, from any
 * device, is reused; only without one is a Solo made here first. Resolves
 * with that Solo's id, saved as greeted, only once the provider says the
 * greeting there has started, and with none when the
 * provider greets no one here, or another agent is the owner's first, so the
 * DM applies. */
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
    if (!welcome.greet) return undefined;
    const greet = welcome.greet;
    const ask = (solo?: string) =>
      greet({
        pubkey: agent,
        community: wssOrigin(community),
        ...(solo ? { solo } : {}),
        signal,
      });
    const recorded = await ask();
    if (!greets(recorded, agent)) return undefined;
    let solo = recorded.solo ?? plannedSolo(scope, agent);
    if (!solo) throw new Error(UNSAVED);
    let greeting = recorded;
    let ensured: string | undefined;
    // Another device's Solo may be the one recorded, its greeting perhaps never
    // handed over: asking there once more has the provider finish it.
    for (let asked = 0; ; asked++) {
      if (soloVerdict(scope, agent, solo) === "rejected") return undefined;
      if (ensured !== solo) {
        await ensureSolo(session, solo, agent, signal);
        ensured = solo;
      }
      if (greeting.status === "started" && greeting.solo === solo) break;
      if (asked === GREETING_ASKS) throw new Error(NOT_READY);
      greeting = await ask(solo);
      if (!greets(greeting, agent)) return undefined;
      if (greeting.status === "not-ready" || !greeting.solo)
        throw new Error(NOT_READY);
      solo = greeting.solo;
    }
    if (!rememberWelcomedChat(scope, agent, solo)) throw new Error(UNSAVED);
    return solo;
  })().finally(() => {
    if (running.get(key)?.work === work) running.delete(key);
  });
  running.set(key, { signal, work });
  return work;
}

/** Whether `greeting` is, or may still become, `agent`'s. */
const greets = (greeting: FirstGreeting, agent: string) =>
  (greeting.status === "started" ||
    greeting.status === "existing" ||
    greeting.status === "not-ready") &&
  greeting.agent === agent;

const sameMembers = (
  members: readonly string[] | undefined,
  expected: string[],
) =>
  !!members &&
  new Set(members).size === expected.length &&
  expected.every((key) => members.includes(key));

/** Whether `solo` is, right now, the owner's private Solo with `agent`: a
 * strong read of the relay's roster must show exactly the two of them. Neither
 * the remembered id nor the cached list is trusted. A check that cannot be
 * made throws. */
export async function verifyOwnerSolo({
  session,
  agent,
  solo,
  signal,
}: {
  session: RelaySession;
  agent: string;
  solo: string;
  signal: AbortSignal;
}): Promise<boolean> {
  // A Solo just made may not be listed yet, which a roster read needs.
  await session.channels.resolve?.([solo], { signal, consistency: "strong" });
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
