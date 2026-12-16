import type { RelayData } from "../relay/service";

/** Whether a native agent's mention continues a Solo chat: one
 * channel-scoped conversation that posts at channel top level. The channel's
 * Solo label decides, as it does for every member and remote agent. A channel
 * not yet known fails rather than guess the routing. Callers freeze
 * the answer for the turn it admits. The session is signed in as `owner`, or
 * as the agent `pubkey` itself when given. */
export async function soloChat(
  relay: () => RelayData | undefined,
  owner: string,
  channelId: string,
  signal: AbortSignal,
  pubkey?: string,
) {
  const snapshot = relay()?.snapshot();
  if (
    snapshot?.status !== "ready" ||
    (snapshot.viewer !== owner && (!pubkey || snapshot.viewer !== pubkey))
  )
    return false;
  signal.throwIfAborted();
  const { channels } = snapshot.session;
  const list = channels.list();
  const channel =
    channels.get?.(channelId) ??
    list.channels.find(({ id }) => id === channelId);
  if (!channel && list.status !== "ready")
    throw new Error(
      `Couldn't read this community's channels to tell where to answer (${list.error ?? "not loaded"}). Try again.`,
    );
  return channel?.channelType === "solo";
}

/** Whether a channel is `owner`'s own Solo chat that nobody else reads: one
 * they created, private, whose relay-confirmed roster holds only them and
 * their `own` agents. A Solo chat can be shared, so its label alone doesn't
 * say who reads it. Anything the relay has not confirmed fails. */
export async function privateSoloChat(
  relay: () => RelayData | undefined,
  owner: string,
  channelId: string,
  own: ReadonlySet<string>,
  signal: AbortSignal,
) {
  if (!(await soloChat(relay, owner, channelId, signal))) return false;
  const snapshot = relay()?.snapshot();
  // A community reconnecting shows what it last knew.
  if (snapshot?.status !== "ready" || snapshot.cached) return false;
  const { channels } = snapshot.session;
  const channel =
    channels.get?.(channelId) ??
    channels.list().channels.find(({ id }) => id === channelId);
  return (
    channel?.creator === owner &&
    !!channel.private &&
    !channel.pending &&
    !channel.cached &&
    !channel.metadataCached &&
    !channel.archived &&
    !!channel.members?.every((member) => member === owner || own.has(member))
  );
}

/** Waits while a chat this device is starting is listed as pending, until
 * `signal` aborts: once it is not, the relay's own record of it says who
 * reads it. False for one still pending. Any other channel is not waited
 * for. */
export async function chatConfirmed(
  relay: () => RelayData | undefined,
  channelId: string,
  signal: AbortSignal,
) {
  const channels = () => {
    const snapshot = relay()?.snapshot();
    return snapshot?.status === "ready" ? snapshot.session.channels : undefined;
  };
  const pending = () => {
    const listed = channels();
    return !!(
      listed?.get?.(channelId) ??
      listed?.list().channels.find(({ id }) => id === channelId)
    )?.pending;
  };
  if (!pending() || signal.aborted) return !pending();
  await new Promise<void>((resolve) => {
    const stops: ((() => unknown) | undefined)[] = [];
    const check = () => {
      if (pending() && !signal.aborted) return;
      for (const stop of stops) stop?.();
      signal.removeEventListener("abort", check);
      resolve();
    };
    stops.push(
      relay()?.subscribe(check),
      channels()?.subscribeList(check, { traffic: false }),
    );
    signal.addEventListener("abort", check);
    check();
  });
  return !pending();
}

/** Whether the agent's turn in `channelId` posts flat, as in a Solo chat, for
 * a community that knows the channel's kind now: one reconnecting, or still
 * listing its channels, leaves it undefined for the harness, which waits for
 * it. The session is signed in as the agent's owner or the agent itself. */
export function flatChannel(
  relay: RelayData | undefined,
  agent: Readonly<{ owner: string; pubkey: string }>,
  channelId: string,
) {
  const snapshot = relay?.snapshot();
  if (
    snapshot?.status !== "ready" ||
    snapshot.cached ||
    (snapshot.viewer !== agent.owner && snapshot.viewer !== agent.pubkey)
  )
    return undefined;
  const { channels } = snapshot.session;
  const kind = (
    channels.get?.(channelId) ??
    channels.list().channels.find(({ id }) => id === channelId)
  )?.channelType;
  return kind ? kind === "solo" : undefined;
}
