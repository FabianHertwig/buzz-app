import type {
  Agent,
  Agents,
  RemoteAgentType,
} from "../../../features/agents/types";
import type { RelayData } from "../../../features/relay/service";
import type { BuilderlabSession, Credential } from "../session";
import {
  isRetryableAgentRead,
  type AgentClient,
  type ToolCallClaim,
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

type ToolClient = Pick<
  AgentClient,
  "claimToolCall" | "settleToolCall" | "publishToolMessage"
>;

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
  const remote: NonNullable<RemoteAgentType["tools"]> = {
    names,
    async publish({ signal, ...input }) {
      // Resolved once: a retry must not move to another server.
      const client = clientFor(input.community);
      const until = Date.now() + CALL_DEADLINE_MS;
      for (let delay = 1000; ; delay = Math.min(delay * 2, 8000)) {
        try {
          return await client.publishToolMessage(input, signal);
        } catch (error) {
          signal.throwIfAborted();
          // An unconfirmed post may be up already. Failing now would let the
          // agent send it again as a new call; the same operation posts once.
          if (!isRetryableAgentRead(error) || Date.now() + delay >= until)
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
          signal: AbortSignal;
          since: number;
        }>
      | undefined;
    let controller: AbortController | undefined;
    let stopActivity: (() => void) | undefined;
    // Servers without tool call routes, each with the sign-in that found it
    // so; they are not asked again under that sign-in. One server lacking
    // the routes says nothing of another community's.
    const absent = new WeakMap<ToolClient, Credential>();
    // The scope each agent's claim loop serves. A loop of an ended scope
    // leaves only after its request rejects, so it must not hold off the next.
    const claiming = new Map<string, NonNullable<typeof scope>>();
    const running = new Map<
      string,
      { claim: ToolCallClaim; signal: AbortSignal }
    >();

    function wanted(agent: Agent, active: NonNullable<typeof scope>) {
      if (
        active !== scope ||
        absent.get(clientFor(agent.relay)) === active.credential ||
        !agents
          .snapshot()
          .agents.some(
            (entry) =>
              entry.key === agent.key &&
              entry.place === "hosted" &&
              !entry.unfinished &&
              entry.type === type,
          )
      )
        return false;
      if (Date.now() - active.since < CALL_DEADLINE_MS) return true;
      if ([...running.keys()].some((key) => key.startsWith(`${agent.key}:`)))
        return true;
      const connection = relay.snapshot();
      return (
        connection.status === "ready" &&
        connection.session.agentActivity
          .snapshot()
          .turns.some(
            (turn) => turn.agent === agent.pubkey && turn.state !== "ended",
          )
      );
    }

    async function settle(
      agent: Agent,
      state: { claim: ToolCallClaim },
      result: Readonly<{ text: string; isError: boolean }>,
      signal: AbortSignal,
    ) {
      for (let delay = 1000; ; delay = Math.min(delay * 2, 8000)) {
        const { claim } = state;
        try {
          const settled = await clientFor(agent.relay).settleToolCall(
            { pubkey: agent.pubkey, community: agent.relay },
            claim,
            result,
            signal,
          );
          // A newer claim of this call replaced the lease meanwhile.
          if (!settled && state.claim !== claim) continue;
          return;
        } catch (error) {
          signal.throwIfAborted();
          if (!isRetryableAgentRead(error) || Date.now() >= claim.deadline)
            throw error;
        }
        await sleep(delay, signal);
      }
    }

    function run(agent: Agent, claim: ToolCallClaim, signal: AbortSignal) {
      const key = `${agent.key}:${claim.id}`;
      const prior = running.get(key);
      // The lease ran out while the tool still runs: settle with the new one.
      // A run that an ended scope stopped settles nothing, so the call runs again.
      if (prior?.signal === signal) {
        prior.claim = claim;
        return;
      }
      const state = { claim, signal };
      running.set(key, state);
      if (!names.includes(claim.name)) names.push(claim.name);
      void (async () => {
        let result: { text: string; isError: boolean };
        try {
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
            signal,
          );
          result = {
            text: typeof reply === "string" ? reply : (reply.text ?? ""),
            isError: false,
          };
        } catch (error) {
          // A call this app stopped stays unsettled, so a later claim runs it.
          if (
            signal.aborted ||
            (error instanceof Error && error.name === "AbortError")
          )
            return;
          result = {
            text: error instanceof Error ? error.message : String(error),
            isError: true,
          };
        }
        await settle(
          agent,
          state,
          { ...result, text: withinLimit(result.text) },
          signal,
        );
      })()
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
          try {
            const found = await client.claimToolCall(
              { pubkey: agent.pubkey, community: agent.relay },
              claimId,
              signal,
            );
            claimId = crypto.randomUUID();
            delay = IDLE_MS;
            if (found) run(agent, found, signal);
          } catch (error) {
            signal.throwIfAborted();
            if ((error as { status?: unknown } | null)?.status === 404) {
              absent.set(client, active.credential);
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
        scope = undefined;
        if (credential && next) {
          controller = new AbortController();
          scope = {
            credential,
            connection: next,
            signal: controller.signal,
            since: Date.now(),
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
      controller?.abort();
      scope = undefined;
    };
  }

  return { remote, start };
}
export type HostedTools = ReturnType<typeof createHostedTools>;
