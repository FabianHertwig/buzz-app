import { useMemo, useSyncExternalStore } from "react";
import type { Agents } from "../../features/agents/service";
import type { RegisteredAgentType } from "../../features/agents/types";
import type { RelayData } from "../../features/relay/service";
import type { Navigation } from "../../features/navigation/controller";
import { readView, writeView } from "../../shared/view-state";
import { wssOrigin } from "../../features/communities/destination";
import type { RelaySession } from "../../features/relay/session";
import { savedAgentStore } from "../../features/solo/default-agent";
import { savedBestie } from "./saved";

/** How long a provider's first-agent call may take before it is given up on. */
export const FIRST_AGENT_TIMEOUT_MS = 10_000;
const REFRESH_ATTEMPTS = 3;
const REFRESH_DELAY_MS = 1_000;

export type FirstHostedType =
  | Readonly<{ status: "ready"; type: RegisteredAgentType }>
  | Readonly<{ status: "checking" | "none" }>;

const NONE: FirstHostedType = { status: "none" };
const CHECKING: FirstHostedType = { status: "checking" };
const opened = "bestie-first-join.v1";

/** The hosted type that can make the owner's first agent now: one whose
 * provider greets first agents, can tell a new customer's first join, can
 * choose a new agent's settings, and is ready for this account. A provider
 * still checking may become ready; any other leaves first setup manual. */
export function firstHostedType(
  types: readonly RegisteredAgentType[],
): FirstHostedType {
  let checking = false;
  for (const type of types) {
    if (
      !type.remote?.welcome?.firstJoin ||
      !type.provider ||
      !type.startingConfig
    )
      continue;
    const { readiness } = type.provider.snapshot();
    if (readiness === "ready") return { status: "ready", type };
    if (readiness === "checking") checking = true;
  }
  return checking ? CHECKING : NONE;
}

const subscribeProviders =
  (types: readonly RegisteredAgentType[]) => (listener: () => void) => {
    const stops = types.flatMap((type) =>
      type.remote?.welcome?.firstJoin && type.provider && type.startingConfig
        ? [type.provider.subscribe(listener)]
        : [],
    );
    return () => {
      for (const stop of stops) stop();
    };
  };

export function useFirstHostedType(
  types: readonly RegisteredAgentType[],
): FirstHostedType {
  const subscribe = useMemo(() => subscribeProviders(types), [types]);
  const key = () => {
    const found = firstHostedType(types);
    return found.status === "ready" ? found.type.key : found.status;
  };
  const shown = useSyncExternalStore(subscribe, key, key);
  return useMemo(() => {
    const type = types.find((candidate) => candidate.key === shown);
    if (type) return { status: "ready", type };
    return shown === "checking" ? CHECKING : NONE;
  }, [types, shown]);
}

/** A first agent's starting settings on `type`: what its creation form would
 * suggest. Its onboarding comes from its provider's greeting. */
export function firstAgentConfig(
  type: RegisteredAgentType,
  signal: AbortSignal,
) {
  return (
    type.startingConfig?.(signal) ??
    Promise.reject(new Error(`${type.title} can’t set up an agent by itself.`))
  );
}

/** Whether the provider confirms `community` as a new customer's first join,
 * where their first agent is set up without asking. Unknown is no. */
export async function confirmedFirstJoin(
  type: RegisteredAgentType,
  community: string,
) {
  try {
    return (
      (await type.remote?.welcome?.firstJoin?.({
        community: wssOrigin(community),
        signal: AbortSignal.timeout(FIRST_AGENT_TIMEOUT_MS),
      })) === true
    );
  } catch {
    return false;
  }
}

/** Opens Bestie once per community and account when the owner has no saved
 * choice and the hosted provider confirms this join as a new customer's
 * first, so their first agent is set up, or the one it holds opened, there
 * without asking. A late answer leaves a page the owner opened meanwhile. */
export function openOnFirstJoin(
  relay: RelayData,
  agents: Pick<Agents, "types" | "subscribe">,
  navigation: Pick<Navigation, "open" | "snapshot">,
) {
  const bestie = savedBestie(relay);
  const asked = new Set<string>();
  let disposed = false;
  let watched: readonly RegisteredAgentType[] = [];
  let stopProviders = () => {};
  const reconcile = () => {
    const types = agents.types();
    if (types !== watched) {
      stopProviders();
      watched = types;
      stopProviders = subscribeProviders(types)(reconcile);
    }
    const snapshot = relay.snapshot();
    const { scope, viewer, session } = snapshot;
    if (
      snapshot.status !== "ready" ||
      !viewer ||
      !scope?.endsWith(`:${viewer}`)
    )
      return;
    if (readView<unknown>(scope, opened, null) === true) return;
    if (!untouched()) return;
    const found = firstHostedType(types);
    if (found.status !== "ready") return;
    const origin = snapshot.origin;
    if (!origin || asked.has(scope)) return;
    asked.add(scope);
    const askedIn = session;
    const visit = navigation.snapshot().attempt.id;
    void confirmedFirstJoin(found.type, origin).then((eligible) => {
      const now = relay.snapshot();
      // The answer is for the account and community it was asked about, and
      // a page the owner opened or a choice they made meanwhile stays.
      if (
        disposed ||
        !eligible ||
        now.scope !== scope ||
        now.session !== askedIn ||
        navigation.snapshot().attempt.id !== visit ||
        !untouched()
      )
        return;
      openBestie(scope);
    });
  };
  // Only an account that never chose, or removed, a Bestie.
  const untouched = () =>
    bestie.known() && !bestie.snapshot() && !bestie.recorded();
  const openBestie = (scope: string) => {
    if (readView<unknown>(scope, opened, null) === true) return;
    if (!writeView(scope, opened, true)) return;
    void navigation.open({
      version: 1,
      kind: "page",
      pluginId: "buzz.bestie",
      pageId: "bestie",
    });
  };
  const stopBestie = bestie.subscribe(reconcile);
  const stopRelay = relay.subscribe(reconcile);
  const stopAgents = agents.subscribe(reconcile);
  reconcile();
  return () => {
    disposed = true;
    stopBestie();
    stopRelay();
    stopAgents();
    stopProviders();
  };
}

/** Whether `agent` is selectable after a fresh read of the account's agents,
 * reading again a few times after a short delay: an agent another device just
 * made may take a moment to appear. */
export async function selectableAfterRefresh(
  session: RelaySession,
  agent: string,
) {
  for (let attempt = 1; ; attempt++) {
    await session.agentChoices.refresh(true, { fresh: true });
    if (
      session.agentChoices
        .snapshot()
        .selectable.some((choice) => choice.pubkey === agent)
    )
      return true;
    if (attempt === REFRESH_ATTEMPTS) return false;
    await new Promise((resolve) => setTimeout(resolve, REFRESH_DELAY_MS));
  }
}

/** Holds the saved Bestie, `agent` or else the current one: the check says
 * whether it is still that one with no choice or removal made here since, so
 * an automatic choice may replace it. */
export function holdBestie(
  session: RelaySession,
  scope: string,
  agent = savedAgentStore(session, scope).snapshot(),
) {
  const bestie = savedAgentStore(session, scope);
  const revision = bestie.revision();
  return () =>
    bestie.snapshot() === agent &&
    bestie.revision() === revision &&
    !bestie.saving();
}
