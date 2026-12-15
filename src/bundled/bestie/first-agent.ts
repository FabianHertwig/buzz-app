import { useMemo, useSyncExternalStore } from "react";
import type { Agents } from "../../features/agents/service";
import type { RegisteredAgentType } from "../../features/agents/types";
import type { RelayData } from "../../features/relay/service";
import type { Navigation } from "../../features/navigation/controller";
import { readView, writeView } from "../../shared/view-state";
import { ONBOARDING_INSTRUCTIONS } from "./onboarding";
import { wssOrigin } from "../../features/communities/destination";
import { savedBestie } from "./saved";

const FIRST_JOIN_TIMEOUT_MS = 10_000;

export type FirstHostedType =
  | Readonly<{ status: "ready"; type: RegisteredAgentType }>
  | Readonly<{ status: "checking" | "none" }>;

const NONE: FirstHostedType = { status: "none" };
const CHECKING: FirstHostedType = { status: "checking" };
const opened = "bestie-first-join.v1";

/** The hosted type that can make the owner's first agent now: one whose
 * provider welcomes first agents, can tell a new customer's first join, can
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
 * suggest, with the onboarding instructions. */
export async function firstAgentConfig(
  type: RegisteredAgentType,
  signal: AbortSignal,
) {
  const config = await (type.startingConfig?.(signal) ??
    Promise.reject(
      new Error(`${type.title} can’t set up an agent by itself.`),
    ));
  return type.adopt
    ? type.adopt({ instructions: ONBOARDING_INSTRUCTIONS }, config)
    : config;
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
        signal: AbortSignal.timeout(FIRST_JOIN_TIMEOUT_MS),
      })) === true
    );
  } catch {
    return false;
  }
}

/** Opens Bestie once per community and account when the owner has no agent
 * and no saved choice, and the hosted provider confirms this join as a new
 * customer's first, so their first agent is set up there without asking. */
export function openOnFirstJoin(
  relay: RelayData,
  agents: Pick<Agents, "types" | "subscribe">,
  navigation: Pick<Navigation, "open">,
) {
  const bestie = savedBestie(relay);
  const asked = new Set<string>();
  let disposed = false;
  let session = relay.snapshot().session;
  let release: (() => void) | undefined;
  let stopChoices: (() => void) | undefined;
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
    if (snapshot.session !== session) {
      session = snapshot.session;
      release?.();
      stopChoices?.();
      release = stopChoices = undefined;
    }
    const { scope, viewer } = snapshot;
    if (
      snapshot.status !== "ready" ||
      !viewer ||
      !scope?.endsWith(`:${viewer}`)
    )
      return;
    if (readView<unknown>(scope, opened, null) === true) return;
    // Only an account that never chose, or removed, a Bestie.
    if (!bestie.known() || bestie.snapshot() || bestie.recorded()) return;
    const found = firstHostedType(types);
    if (found.status !== "ready") return;
    const choices = session.agentChoices;
    if (!release) {
      release = choices.retain();
      stopChoices = choices.subscribe(reconcile);
    }
    const read = choices.snapshot();
    const archived =
      read.archives.status === "ready" ||
      read.archives.status === "unavailable";
    if (read.pending || !archived) {
      choices.ensure(true, true);
      return;
    }
    if (!read.complete || read.error || read.identities.length) return;
    const origin = snapshot.origin;
    if (!origin || asked.has(scope)) return;
    asked.add(scope);
    const askedIn = session;
    void confirmedFirstJoin(found.type, origin).then((eligible) => {
      const now = relay.snapshot();
      // The answer is for the account and community it was asked about.
      if (
        disposed ||
        !eligible ||
        now.scope !== scope ||
        now.session !== askedIn
      )
        return;
      openBestie(scope);
    });
  };
  const openBestie = (scope: string) => {
    if (readView<unknown>(scope, opened, null) === true) return;
    if (!writeView(scope, opened, true)) return;
    release?.();
    stopChoices?.();
    release = stopChoices = undefined;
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
    stopChoices?.();
    release?.();
  };
}
