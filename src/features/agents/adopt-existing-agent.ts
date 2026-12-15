const PUBKEY = /^[0-9a-f]{64}$/;

/** A provider's answer to a first agent: this owner and community already
 * have one, `pubkey`'s, from another device. Nothing was made or changed for
 * this request, so the caller adopts that agent instead of making another. */
export class AdoptExistingAgent extends Error {
  /** `request` is the creation request whose answer named the winner, when
   * Buzz keeps that answer pending until it is adopted. */
  constructor(
    readonly pubkey: string,
    readonly request?: string,
  ) {
    super("Your agent from another device is already set up.");
    this.name = "AdoptExistingAgent";
  }
}

/** The adoption `reason` is, with a malformed winner's key refused. */
export function adoption(reason: unknown) {
  if (!(reason instanceof AdoptExistingAgent)) return undefined;
  if (!PUBKEY.test(reason.pubkey))
    throw new Error("The provider returned an invalid existing agent");
  return reason;
}

/** A provider no longer has the agent being set up, such as a first agent it
 * expired before its owner finished. */
export class AgentNotFound extends Error {
  constructor(message = "The provider no longer has this agent.") {
    super(message);
    this.name = "AgentNotFound";
  }
}

const PENDING = "buzz.agents.pending-adoption.v1:";

/** What names a creation: the account, the name and the community whose first
 * agent it asked for. */
export type AdoptionScope = readonly [
  target: string,
  subject: string,
  name: string,
  community: string,
];

const pendingKey = (scope: AdoptionScope) =>
  PENDING + JSON.stringify([scope[0], scope[1], scope[2], scope[3]]);

/** Keeps the winner of a creation's lost first-agent request, answered for
 * `request`, until its adoption completes, so the same name again adopts it
 * and never registers a second agent, in a reopened dialog or after a
 * restart. Whether it was saved is returned. */
export function rememberAdoption(
  scope: AdoptionScope,
  pubkey: string,
  request: string,
) {
  try {
    localStorage.setItem(
      pendingKey(scope),
      JSON.stringify({ pubkey, request }),
    );
    return true;
  } catch {
    return false;
  }
}

/** The winner still waiting to be adopted for this creation. It never
 * expires: only its adoption completing ends it. One that can't be read
 * throws, since the winner's fate is then unknown and a new registration could
 * make a second agent. */
export function pendingAdoption(scope: AdoptionScope) {
  let saved: { pubkey?: unknown; request?: unknown } | null;
  try {
    saved = JSON.parse(localStorage.getItem(pendingKey(scope)) ?? "null");
  } catch {
    throw new Error(
      "Could not read the pending adoption. No new agent was registered. Retry, or check the agent list before creating with a different name.",
    );
  }
  if (!saved) return undefined;
  if (
    typeof saved.pubkey !== "string" ||
    !PUBKEY.test(saved.pubkey) ||
    typeof saved.request !== "string"
  )
    throw new Error(
      "The pending adoption cannot be used. No new agent was registered. Check the agent list before creating with a different name.",
    );
  return new AdoptExistingAgent(saved.pubkey, saved.request);
}

/** Ends the pending adoption `adoption` names, once its agent is available
 * here and chosen or opened. A different or newer pending request for the
 * same agent or name is left alone. */
export function completeAdoption(
  adoption: Pick<AdoptExistingAgent, "pubkey" | "request">,
) {
  if (adoption.request === undefined) return;
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const storageKey = localStorage.key(i);
      if (!storageKey?.startsWith(PENDING)) continue;
      const saved = JSON.parse(localStorage.getItem(storageKey) ?? "null");
      if (
        saved?.pubkey === adoption.pubkey &&
        saved.request === adoption.request
      )
        localStorage.removeItem(storageKey);
    }
  } catch {
    // A record left behind only repeats an adoption already done.
  }
}

/** Ends `account`'s pending adoptions of `pubkey` in `community`, once that
 * agent opened here by any route, so the same name creates again. Another
 * account's or community's record of it is left alone. */
export function adoptionOpened(
  account: readonly [target: string, subject: string],
  pubkey: string,
  community: string,
) {
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const storageKey = localStorage.key(i);
      if (!storageKey?.startsWith(PENDING)) continue;
      const scope: unknown = JSON.parse(storageKey.slice(PENDING.length));
      if (
        !Array.isArray(scope) ||
        scope[0] !== account[0] ||
        scope[1] !== account[1] ||
        scope[3] !== community
      )
        continue;
      if (
        JSON.parse(localStorage.getItem(storageKey) ?? "null")?.pubkey ===
        pubkey
      )
        localStorage.removeItem(storageKey);
    }
  } catch {
    // A record left behind only repeats an adoption already done.
  }
}

/** Ends every pending adoption of `pubkey`: the provider confirmed deleting
 * it, so no adoption of it remains to wait for. Never for an agent that is
 * only missing from a list, which a lagging replica also shows. */
export function retireAdoptions(pubkey: string) {
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const storageKey = localStorage.key(i);
      if (!storageKey?.startsWith(PENDING)) continue;
      if (
        JSON.parse(localStorage.getItem(storageKey) ?? "null")?.pubkey ===
        pubkey
      )
        localStorage.removeItem(storageKey);
    }
  } catch {
    // A record left behind only keeps its name waiting for the agent.
  }
}
