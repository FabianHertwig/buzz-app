import type {
  Agent,
  Agents,
  RemoteAgentType,
} from "../../../features/agents/types";
import type { RelayData } from "../../../features/relay/service";
import type { RelaySession } from "../../../features/relay/session";
import type { BuilderlabSession, Credential } from "../session";
import {
  isRetryableAgentRead,
  type AgentClient,
  communityOrigin,
  type ToolCallClaim,
  toolCallTimeLeft,
} from "./client";

/** Between claims while an agent has nothing waiting. */
const IDLE_MS = 2000;
const MAX_BACKOFF_MS = 30_000;
/** How long Beekeeper keeps offering a call. A call made before this app
 * started or signed in is gone after this long, so an agent with no turn in
 * view is asked only until then. */
const CALL_DEADLINE_MS = 120_000;
/** The most UTF-8 bytes Beekeeper takes as a call's result. */
const MAX_RESULT_BYTES = 32 * 1024;
const CUT = "\n[Result cut: it was over 32 KiB.]";

/** `text` within the result limit. A larger result is refused, which would
 * leave the call unsettled and run its tool again on each later claim. */
function withinLimit(text: string) {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= MAX_RESULT_BYTES) return text;
  const kept = new TextDecoder()
    .decode(bytes.subarray(0, MAX_RESULT_BYTES - CUT.length))
    // The cut may split a character, which decodes to U+FFFD.
    .replace(/\uFFFD+$/, "");
  return kept + CUT;
}

function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    }, ms);
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", stop, { once: true });
  });
}

type Run = {
  /** The agent the call runs as. */
  pubkey: string;
  claim: ToolCallClaim;
  /** The server that issued the claim's lease, which alone takes it. */
  client: ToolClient;
  signal: AbortSignal;
  done: Promise<void>;
};
/** Calls in progress by agent and call id. Agents joins a call that still
 * runs under its id, also one a disabled plugin left to end, so these outlive
 * the plugin's activation: a later claim waits for the run before it. */
const running = new Map<string, Run>();

type ToolClient = Pick<
  AgentClient,
  "credential" | "claimToolCall" | "settleToolCall" | "publishToolMessage"
>;
/** The server and the sign-in there that gave an answer. An answer holds
 * only while that server still serves the community under that sign-in. */
type Issuer = Readonly<{ client: ToolClient; credential: Credential }>;

/** Runs hosted agents' plugin tool calls in this app: Beekeeper holds each
 * call until the signed-in owner's app claims it, the host runs the tool as
 * the agent, and the result goes back under the claim's lease.
 *
 * `clientFor` gives the client of a community's own sign-in server. The host
 * also posts for communities that are not in view, and a message must never
 * go to the server of the one that is. */
export function createHostedTools(
  clientFor: (community: string) => ToolClient,
) {
  // Beekeeper decides which tools its agents may call and names one in each
  // claim, so the names the host checks are the ones claims have carried.
  const names: string[] = [];
  // What each agent may call, by agent key: Beekeeper's list from its last
  // claim answer, or for an older Beekeeper the names its claims have
  // carried. One agent's list says nothing of another's.
  const allowed = new Map<
    string,
    Issuer & Readonly<{ tools: readonly string[]; relay: string }>
  >();
  const allowedKey = (community: string, pubkey: string) =>
    JSON.stringify([communityOrigin(community), pubkey]);
  const holds = (answer: Issuer, relay: string) =>
    clientFor(relay) === answer.client &&
    answer.client.credential() === answer.credential;
  // The origin of the community whose calls this app claims now.
  let serving: string | undefined;
  /** The tools `agent` may call now; none until Beekeeper has said so. Its
   * community is named by relay URL or by HTTPS origin, alike. A call is
   * claimed only for the community in view, and a list is only as good as
   * the sign-in that gave it. */
  const namesFor = (agent: Readonly<{ pubkey: string; community: string }>) => {
    const found = allowed.get(allowedKey(agent.community, agent.pubkey));
    return found &&
      serving === communityOrigin(agent.community) &&
      holds(found, found.relay)
      ? found.tools
      : [];
  };
  const remote: NonNullable<RemoteAgentType["tools"]> = {
    names,
    namesFor,
    async publish({ signal, ...input }) {
      // Resolved once: a retry must not move to another server.
      const client = clientFor(input.community);
      const until = performance.now() + CALL_DEADLINE_MS;
      // A running tool's own post is named by its call's id and ends with
      // the call: Beekeeper has given the call up by then, and a device
      // that slept can get here before the call's timer does. A message the
      // host queued has another name and its own lifetime.
      const call = [...running.values()].find(
        (state) =>
          state.pubkey === input.pubkey &&
          input.operation.startsWith(`${state.claim.id}:`),
      );
      const still = () => {
        if (call && toolCallTimeLeft(call.claim) <= 0)
          throw new DOMException("The tool call is over.", "AbortError");
      };
      for (let delay = 1000; ; delay = Math.min(delay * 2, 8000)) {
        still();
        try {
          return await client.publishToolMessage(input, signal, still);
        } catch (error) {
          signal.throwIfAborted();
          still();
          // An unconfirmed post may be up already. Failing now would let the
          // agent send it again as a new call; the same operation posts once.
          if (
            !isRetryableAgentRead(error) ||
            performance.now() + delay >= until
          )
            throw error;
        }
        await sleep(delay, signal);
      }
    },
  };

  function start({
    agents,
    relay,
    session,
    type,
  }: {
    agents: Pick<Agents, "snapshot" | "subscribe" | "callHostedTool">;
    relay: RelayData;
    session: BuilderlabSession;
    /** The key of the agent type whose agents Beekeeper hosts. */
    type: string;
  }) {
    let scope:
      | Readonly<{
          credential: Credential;
          connection: unknown;
          channels: RelaySession["channels"];
          live: RelaySession["live"];
          activity: Readonly<{ activate(): () => void }>;
          signal: AbortSignal;
          /** When the scope began, as a `performance.now()` time. */
          began: number;
        }>
      | undefined;
    let controller: AbortController | undefined;
    let stopActivity: (() => void) | undefined;
    // The activity lease, `null` while `activate` runs: it notifies `sync`
    // before it returns, which must not take a second lease.
    let release: (() => void) | null | undefined;
    function observe(activity?: Readonly<{ activate(): () => void }>) {
      if (!activity) {
        release?.();
        release = undefined;
      } else if (release === undefined) {
        release = null;
        const stop = activity.activate();
        // A notification during `activate` may have ended the need for it.
        if (release === null) release = stop;
        else stop();
      }
    }
    // Agents whose server answered that it has no tool calls for them; they
    // are not asked again while that answer holds. Beekeeper answers so for
    // a server without the routes and for an agent it does not serve, so one
    // agent's answer says nothing of another's.
    const absent = new Map<string, Issuer>();
    const lacks = (agent: Agent) => {
      const found = absent.get(agent.key);
      return !!found && holds(found, agent.relay);
    };
    // The scope each agent's claim loop serves. A loop of an ended scope
    // leaves only after its request rejects, so it must not hold off the next.
    const claiming = new Map<string, NonNullable<typeof scope>>();
    const served = (entry: Agent) =>
      entry.place === "hosted" && !entry.unfinished && entry.type === type;

    function wanted(agent: Agent, active: NonNullable<typeof scope>) {
      if (
        active !== scope ||
        lacks(agent) ||
        !agents
          .snapshot()
          .agents.some((entry) => entry.key === agent.key && served(entry))
      )
        return false;
      const now = Date.now();
      if (performance.now() - active.began < CALL_DEADLINE_MS) return true;
      // A tool can stay pending after its signal stopped it. Only a run of
      // this scope whose call can still be settled keeps the loop alive.
      for (const [key, state] of running)
        if (
          key.startsWith(`${agent.key}:`) &&
          state.signal === active.signal &&
          toolCallTimeLeft(state.claim) > 0
        )
          return true;
      const connection = relay.snapshot();
      return (
        connection.status === "ready" &&
        connection.session.agentActivity.snapshot().turns.some(
          (turn) =>
            turn.agent === agent.pubkey &&
            (turn.state === "working" ||
              // A turn whose end was missed stays unknown for good. Its last
              // sign of life counts only as long as a call of its could wait.
              (turn.state === "unknown" &&
                now - turn.timestamp < CALL_DEADLINE_MS)),
        )
      );
    }

    async function settle(
      agent: Agent,
      state: Pick<Run, "claim" | "client">,
      result: Readonly<{ text: string; isError: boolean }>,
      signal: AbortSignal,
    ) {
      for (let delay = 1000; ; delay = Math.min(delay * 2, 8000)) {
        const { claim } = state;
        // Beekeeper refuses a result after the call's deadline.
        const over = () => toolCallTimeLeft(claim) <= 0;
        if (over()) return;
        try {
          const settled = await state.client.settleToolCall(
            { pubkey: agent.pubkey, community: agent.relay },
            claim,
            result,
            signal,
            () => {
              if (over())
                throw new DOMException("The tool call is over.", "AbortError");
            },
          );
          // A newer claim of this call replaced the lease meanwhile.
          if (!settled && state.claim !== claim) continue;
          return;
        } catch (error) {
          signal.throwIfAborted();
          if (over()) return;
          if (!isRetryableAgentRead(error)) throw error;
        }
        await sleep(delay, signal);
      }
    }

    /** Waits until the call's channel is known from this connection, or the
     * connection has verified its roster and so shows the channel is not
     * there. The connection is ready before its channels are read, and a
     * complete read lists no channel until the roster's signer is known.
     * Agents refuses a call in a channel it has only from cache. */
    function discovered(
      channel: string,
      active: NonNullable<typeof scope>,
      signal: AbortSignal,
    ) {
      const { channels, live } = active;
      const known = () => {
        const list = channels.list();
        const summary =
          list.channels.find((item) => item.id === channel) ??
          channels.get?.(channel);
        return (
          (!!summary && !summary.cached) ||
          // A verified roster that was cut short can lack a channel that
          // is there, so only a whole one shows that a channel is not.
          (live.snapshot().roster.state === "verified" &&
            list.coverage !== "partial")
        );
      };
      return new Promise<void>((resolve, reject) => {
        if (known()) return resolve();
        const end = () => {
          for (const stop of stops) stop();
          signal.removeEventListener("abort", abort);
        };
        const abort = () => {
          end();
          reject(signal.reason);
        };
        const check = () => {
          if (!known()) return;
          end();
          resolve();
        };
        const stops = [channels.subscribeList(check), live.subscribe(check)];
        signal.addEventListener("abort", abort, { once: true });
      });
    }

    async function execute(
      agent: Agent,
      state: Run,
      active: NonNullable<typeof scope>,
    ) {
      const { claim, signal } = state;
      const left = toolCallTimeLeft(claim);
      // Stopped, or timed out at Beekeeper, while it waited: the tool must
      // not act for a call that is over.
      if (signal.aborted || left <= 0) return;
      const expired = new AbortController();
      const timer = setTimeout(() => expired.abort(), left);
      const live = AbortSignal.any([signal, expired.signal]);
      let result: { text: string; isError: boolean };
      try {
        await discovered(claim.channel, active, live);
        // A device that slept past the deadline can resume here before the
        // overdue timer runs.
        if (toolCallTimeLeft(claim) <= 0) return;
        const reply = await agents.callHostedTool(
          {
            id: claim.id,
            turn: claim.turn,
            pubkey: agent.pubkey,
            channel: claim.channel,
            ...(claim.root ? { root: claim.root } : {}),
            name: claim.name,
            args: claim.args,
          },
          live,
        );
        // A tool that ignored its stop has nothing left to settle.
        if (live.aborted) return;
        // Beekeeper takes text only. An empty success would hide the image.
        if (typeof reply !== "string" && !reply.text)
          throw new Error(
            `${claim.name} returned an image, which a hosted agent cannot receive.`,
          );
        result = {
          text: typeof reply === "string" ? reply : (reply.text ?? ""),
          isError: false,
        };
      } catch (error) {
        // A call this app stopped stays unsettled, so a later claim runs it.
        if (
          live.aborted ||
          (error instanceof Error && error.name === "AbortError")
        )
          return;
        result = {
          text: error instanceof Error ? error.message : String(error),
          isError: true,
        };
      } finally {
        clearTimeout(timer);
      }
      await settle(
        agent,
        state,
        { ...result, text: withinLimit(result.text) },
        live,
      );
    }

    function run(
      agent: Agent,
      claim: ToolCallClaim,
      client: ToolClient,
      active: NonNullable<typeof scope>,
    ) {
      const { signal } = active;
      const key = `${agent.key}:${claim.id}`;
      const prior = running.get(key);
      // The lease ran out while the tool still runs: settle with the new one.
      if (prior?.signal === signal) {
        prior.claim = claim;
        prior.client = client;
        return;
      }
      if (!names.includes(claim.name)) names.push(claim.name);
      // A run that an ended scope stopped settles nothing, so the call runs
      // again. Agents joins a call that still runs under its id, so this one
      // starts only after the stopped run has ended: the end of that run
      // must not pass as this claim's result.
      const state: Run = {
        pubkey: agent.pubkey,
        claim,
        client,
        signal,
        done: Promise.resolve(),
      };
      running.set(key, state);
      state.done = (prior?.done ?? Promise.resolve())
        .then(() => execute(agent, state, active))
        .catch((error) => {
          if (!signal.aborted)
            console.warn("Builderlab tool call was not settled", {
              agent: agent.pubkey,
              call: claim.id,
              error,
            });
        })
        .finally(() => {
          if (running.get(key) === state) running.delete(key);
        });
    }

    async function claim(agent: Agent, active: NonNullable<typeof scope>) {
      const { signal } = active;
      let claimId = crypto.randomUUID();
      let delay = IDLE_MS;
      try {
        while (wanted(agent, active)) {
          // Resolved for each request: the community's sign-in server can
          // become known, or change, while this loop lives.
          const client = clientFor(agent.relay);
          const credential = client.credential();
          // The answer's sign-in: the client refuses an answer to a sign-in
          // that has ended, so it is the one before and after the request.
          const issuer = () =>
            credential && client.credential() === credential
              ? { client, credential }
              : undefined;
          try {
            const { claim: found, tools } = await client.claimToolCall(
              { pubkey: agent.pubkey, community: agent.relay },
              claimId,
              signal,
            );
            claimId = crypto.randomUUID();
            delay = IDLE_MS;
            const key = allowedKey(agent.relay, agent.pubkey);
            const from = issuer();
            if (from && active === scope) {
              const entry = allowed.get(key);
              // Names an earlier sign-in's claims carried are not this one's.
              const prior =
                entry?.client === client && entry.credential === credential
                  ? entry.tools
                  : [];
              const next =
                tools ??
                (found && !prior.includes(found.name)
                  ? [...prior, found.name]
                  : prior);
              allowed.set(key, { ...from, tools: next, relay: agent.relay });
            }
            if (found) run(agent, found, client, active);
          } catch (error) {
            signal.throwIfAborted();
            if ((error as { status?: unknown } | null)?.status === 404) {
              const from = issuer();
              if (from) absent.set(agent.key, from);
              allowed.delete(allowedKey(agent.relay, agent.pubkey));
              // Its agents may have been the last reason to observe activity.
              sync();
              return;
            }
            // A lost answer may have issued a lease: ask for the same claim.
            if (!isRetryableAgentRead(error)) claimId = crypto.randomUUID();
            delay = Math.min(delay * 2, MAX_BACKOFF_MS);
          }
          await sleep(delay, signal);
        }
      } catch {
        // The sign-in or connection ended; `attach` starts over.
      } finally {
        if (claiming.get(agent.key) === active) claiming.delete(agent.key);
      }
    }

    function sync() {
      const active = scope;
      if (!active) return;
      // A new turn is seen only while activity is observed, which Agent
      // Activity being off would otherwise leave to chance.
      observe(
        agents.snapshot().agents.some((agent) => served(agent) && !lacks(agent))
          ? active.activity
          : undefined,
      );
      for (const agent of agents.snapshot().agents) {
        if (claiming.get(agent.key) === active || !wanted(agent, active))
          continue;
        claiming.set(agent.key, active);
        void claim(agent, active);
      }
    }

    function attach() {
      const connection = relay.snapshot();
      const signedIn = session.snapshot();
      const ready =
        connection.status === "ready" &&
        !connection.cached &&
        signedIn.status === "signed-in" &&
        signedIn.account?.canUseRemoteAgents;
      const credential = ready ? session.credential() : undefined;
      const next = ready ? connection.session : undefined;
      if (scope?.credential !== credential || scope?.connection !== next) {
        controller?.abort();
        stopActivity?.();
        stopActivity = undefined;
        observe();
        scope = undefined;
        serving = undefined;
        allowed.clear();
        if (credential && next) {
          const { origin } = connection;
          serving = origin && communityOrigin(origin);
          controller = new AbortController();
          scope = {
            credential,
            connection: next,
            channels: next.channels,
            live: next.live,
            activity: next.agentActivity,
            signal: controller.signal,
            began: performance.now(),
          };
          stopActivity = next.agentActivity.subscribe(sync);
        }
      }
      sync();
    }

    const stops = [
      relay.subscribe(attach),
      session.subscribe(attach),
      agents.subscribe(sync),
    ];
    attach();
    return () => {
      for (const stop of stops) stop();
      stopActivity?.();
      observe();
      controller?.abort();
      scope = undefined;
      serving = undefined;
      allowed.clear();
    };
  }

  return { remote, namesFor, start };
}
export type HostedTools = ReturnType<typeof createHostedTools>;
