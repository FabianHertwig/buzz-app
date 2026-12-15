import { BuilderlabLogoIcon } from "../../../shared/design-system/icons";
import { createRemoteActivityTab } from "./RemoteActivityTab";
import { createSettingsTab } from "./Instructions";
import { createProfileActions } from "./SignInFooter";
import {
  creationConfig,
  createCreationAction,
  createCreationFields,
  EMPTY_CREATION,
  type CreationConfig,
} from "./Create";
import type { AgentType } from "../../../features/agents/service";
import {
  AdoptExistingAgent,
  adoptionOpened,
  pendingAdoption,
  rememberAdoption,
} from "../../../features/agents/adopt-existing-agent";
import type { RelayData } from "../../../features/relay/service";
import type { AgentClient } from "../agents/client";
import {
  clearRegistration,
  releaseAdoptions,
  retainForAdoption,
  firstAgentRequest,
  pendingOrdinary,
  registrationExpired,
  requestFirstAgent,
  retireFirstAgent,
  legacyReadable,
  type RegistrationIntent,
} from "../agents/registration";
import { sessionTarget, type BuilderlabSession } from "../session";

const PREFIX = "buzz.builderlab.adapter-identity.v1:";
type Identity = {
  target: string;
  subject: string;
  id: string;
  registration?: RegistrationIntent;
  /** Set while a first agent's setup is unfinished: the community its
   * registration reserved, kept with `registration` to replay it. */
  first?: Readonly<{ community: string }>;
};

/** Bridge Agents' lifecycle and provider settings to Beekeeper. */
export function builderlabType(
  client: AgentClient,
  session: BuilderlabSession,
  relay: RelayData,
  openIdentity?: () => void,
  openSettings?: (section: string) => void,
): AgentType {
  const scope = () => ({
    target: sessionTarget(session),
    subject: session.credential().account.subject,
  });
  function remember(
    pubkey: string,
    id: string,
    registration?: RegistrationIntent,
    first?: Identity["first"],
  ) {
    // Retain the backend ID for delete replay, including after backend removal.
    // This contains neither a credential nor an owner proof.
    const saved: Identity = { ...scope(), id };
    if (registration)
      saved.registration = first ? legacyReadable(registration) : registration;
    if (first) saved.first = first;
    localStorage.setItem(PREFIX + pubkey, JSON.stringify(saved));
    return saved;
  }
  function identity(pubkey: string): Identity | undefined {
    const saved = localStorage.getItem(PREFIX + pubkey);
    if (saved === null) return undefined;
    const value: Identity = JSON.parse(saved);
    if (
      !value ||
      typeof value.target !== "string" ||
      typeof value.subject !== "string" ||
      typeof value.id !== "string" ||
      !value.id.trim()
    )
      throw new Error("Saved Builderlab agent identity is invalid.");
    const current = scope();
    // Another server's agent is managed only from one of its communities.
    if (value.target !== current.target)
      throw new Error(
        "This agent is on another Builderlab server. Open one of its communities to manage it.",
      );
    if (value.subject !== current.subject)
      throw new Error(
        "Sign in to the Builderlab account that created this agent.",
      );
    return value;
  }
  /** The agent's saved identity, else the signed-in account's listing of it. */
  async function resolve(pubkey: string, signal: AbortSignal) {
    const saved = identity(pubkey);
    if (saved) return saved;
    const credential = session.credential();
    const agent = (await client.list(signal)).find(
      (row) => row.pubkey === pubkey,
    );
    if (session.credential() !== credential)
      throw new DOMException("Builderlab session changed.", "AbortError");
    if (!agent) throw new Error("Agent not found in this Builderlab account.");
    return remember(pubkey, agent.id);
  }
  /** The signed-in account's listing of the agent, with its instructions.
   * It never starts browser login: only the pane's Sign in does, so a tab
   * that reads instructions when it opens asks the owner to sign in first. */
  async function listed(pubkey: string, signal: AbortSignal) {
    const credential = session.credential();
    const agent = (await client.list(signal)).find(
      (row) => row.pubkey === pubkey,
    );
    if (session.credential() !== credential)
      throw new DOMException("Builderlab session changed.", "AbortError");
    if (!agent) throw new Error("Agent not found in this Builderlab account.");
    return agent;
  }
  /** Runs an operation on the server it started on: a selection that moves
   * the session to another server aborts it before its next request. */
  async function pinned<T>(
    signal: AbortSignal,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const target = sessionTarget(session);
    const moved = new AbortController();
    const stop = session.subscribe(() => {
      if (sessionTarget(session) !== target)
        moved.abort(
          new Error(
            "The selected community uses another Builderlab server. Try again from this agent's community.",
          ),
        );
    });
    try {
      return await run(AbortSignal.any([signal, moved.signal]));
    } finally {
      stop();
    }
  }
  async function validateCreation(config: unknown, signal: AbortSignal) {
    await session.ensureSignedIn(signal);
    const catalog = await client.modelCatalog(signal);
    const draft = creationConfig(config);
    if (draft.subject !== session.credential().account.subject)
      throw new Error(
        "Sign in to the Builderlab account that selected these model settings.",
      );
    if (
      !catalog.models
        .find((model) => model.id === draft.modelId)
        ?.supportedReasoningEfforts.includes(draft.reasoningEffort)
    )
      throw new Error(
        "Choose a model and thinking level offered in the model catalog.",
      );
    return draft;
  }
  return {
    id: "builderlab",
    title: "Builderlab",
    icon: BuilderlabLogoIcon,
    description: "Sign in to Builderlab when creating an agent.",
    defaults: () => ({ config: { ...EMPTY_CREATION } }),
    startingConfig: async (signal) => {
      const login = session.snapshot();
      if (login.status !== "signed-in" || !login.account)
        throw new Error("Sign in to Builderlab first.");
      const { recommended } = await client.modelCatalog(signal);
      if (!recommended)
        throw new Error("Builderlab didn’t suggest a model for a new agent.");
      return {
        ...EMPTY_CREATION,
        ...recommended,
        subject: login.account.subject,
      };
    },
    // Instructions brought to a new agent, as from an agent card, and taken
    // along when its creation moves to another harness.
    adopt: (carry, saved) => ({
      ...(saved as CreationConfig),
      instructions:
        carry.instructions ?? (saved as CreationConfig).instructions,
    }),
    carry: (config) => ({
      instructions: (config as CreationConfig).instructions,
    }),
    ...createCreationFields(client, session),
    CreateAction: createCreationAction(session),
    ProfileActions: createProfileActions(session),
    tabs: [
      {
        id: "settings",
        title: "Settings",
        role: "settings",
        splitSettings: true,
        component: createSettingsTab(client, session, openIdentity),
      },
      {
        id: "activity",
        title: "Activity",
        role: "activity",
        component: createRemoteActivityTab(
          relay,
          client,
          session,
          openSettings,
        ),
      },
    ],
    remote: {
      provision: ({ name, picture, config, community, firstAgent, signal }) =>
        pinned(signal, async (signal) => {
          await validateCreation(config, signal);
          const first = firstAgent ? { community } : undefined;
          const agent = await client.register(
            name,
            signal,
            ({ pubkey, id }, intent, effective) =>
              remember(pubkey, id, intent, effective),
            picture,
            first,
            undefined,
            community,
          );
          return {
            pubkey: agent.pubkey,
            ...(agent.picture ? { picture: agent.picture } : {}),
            ...(agent.first ? { firstAgent: true as const } : {}),
          };
        }),
      recover: ({ name, signal }) =>
        pinned(signal, async (signal) => {
          await session.ensureSignedIn(signal);
          const { target, subject } = scope();
          const pending = pendingOrdinary(target, subject, name.trim());
          if (!pending) return undefined;
          const agent = await client.register(
            name,
            signal,
            ({ pubkey, id }, intent) => remember(pubkey, id, intent),
            undefined,
            undefined,
            pending,
          );
          return {
            pubkey: agent.pubkey,
            ...(agent.picture ? { picture: agent.picture } : {}),
          };
        }),
      retire: ({ community }) => {
        const { target, subject } = scope();
        retireFirstAgent(target, subject, community);
      },
      opened: ({ pubkey, community }) => {
        // Signed out, the record waits until the account is known again.
        let account: ReturnType<typeof scope>;
        try {
          account = scope();
        } catch {
          return;
        }
        adoptionOpened([account.target, account.subject], pubkey, community);
        releaseAdoptions(account.target, account.subject);
      },
      provenance: ({ pubkey, community }) => {
        let saved: Identity | undefined;
        try {
          saved = identity(pubkey);
        } catch {
          return false;
        }
        if (!saved?.registration) return false;
        const first = saved.first ?? requestFirstAgent(saved.registration);
        if (first?.community !== community) return false;
        clearRegistration(saved.registration);
        remember(pubkey, saved.id, undefined, first);
        return true;
      },
      release: ({ pubkey }) => {
        const saved = identity(pubkey);
        if (saved?.registration && !saved.first)
          clearRegistration(saved.registration);
      },
      activate: ({ pubkey, name, auth, community, config, signal }) =>
        pinned(signal, async (signal) => {
          await session.ensureSignedIn(signal);
          const saved = identity(pubkey);
          const draft =
            config === undefined
              ? undefined
              : await validateCreation(config, signal);
          // Agents persisted unfinished setup before invoking activation.
          // Until here, a failed setup write must still replay the original
          // provision. A first agent's is kept until attestation, since
          // another agent may hold the reservation by then.
          if (saved?.registration && !saved.first)
            clearRegistration(saved.registration);
          try {
            await client.activate(pubkey, auth, community, signal);
          } catch (error) {
            if (saved?.registration && error instanceof AdoptExistingAgent) {
              // Kept until the winner is adopted, so the same name adopts it
              // instead of registering another agent, once the dialog that
              // saw the winner is gone. While it can't be saved, the request
              // stays to be replayed.
              const { target, subject } = scope();
              if (
                !rememberAdoption(
                  [target, subject, name.trim(), community],
                  error.pubkey,
                  saved.registration.key,
                )
              )
                throw new Error(
                  "Could not save the existing agent to adopt. Retry setup in Agents.",
                );
              retainForAdoption(saved.registration, community);
              throw new AdoptExistingAgent(
                error.pubkey,
                saved.registration.key,
              );
            }
            throw error;
          }
          // Attested, it is never registered again, but stays the first
          // agent until its setup finishes, since Stable drops that from it.
          if (saved?.first) {
            if (saved.registration) clearRegistration(saved.registration);
            remember(pubkey, saved.id, undefined, saved.first);
          }
          if (draft) await client.configure(pubkey, draft, signal);
        }),
      reregister: ({ pubkey, name, community, signal }) =>
        pinned(signal, async (signal) => {
          await session.ensureSignedIn(signal);
          const saved = identity(pubkey);
          // Stable records a first agent's request it replayed as an ordinary
          // one, so the first agent's own record of that request names it.
          const first =
            saved?.first ??
            (saved?.registration &&
              firstAgentRequest(
                saved.target,
                saved.subject,
                name.trim(),
                saved.registration.key,
              ));
          if (!saved || !first) return { pubkey };
          const firstAgent = true as const;
          if (!saved.registration) return { pubkey, firstAgent };
          // Kept with the agent, so its activation keeps the status too.
          if (!saved.first)
            remember(pubkey, saved.id, saved.registration, first);
          const adopting = pendingAdoption([
            saved.target,
            saved.subject,
            name.trim(),
            community,
          ]);
          if (adopting?.request === saved.registration.key) throw adopting;
          // Past Beekeeper's replay window its key can't be replayed, and a
          // new key could make a second agent: attest the one it made.
          if (registrationExpired(saved.registration))
            return { pubkey, firstAgent };
          const agent = await client.register(
            name,
            signal,
            ({ pubkey: made, id }, intent) => remember(made, id, intent, first),
            undefined,
            first,
            saved.registration,
          );
          return { pubkey: agent.pubkey, firstAgent };
        }),
      profile: ({ signal, ...profile }) =>
        pinned(signal, async (signal) => {
          await session.ensureSignedIn(signal);
          await client.updateProfile(profile, signal);
        }),
      interrupt: ({ pubkey, signal, ...place }) =>
        pinned(signal, async (signal) => {
          // A stop is urgent: it never waits on an interactive sign-in.
          session.credential();
          return client.cancelTurn(
            await resolve(pubkey, signal),
            place,
            signal,
          );
        }),
      instructions: {
        get: ({ pubkey, signal }) =>
          pinned(
            signal,
            async (signal) => (await listed(pubkey, signal)).instructions ?? "",
          ),
        set: ({ pubkey, instructions, signal }) =>
          pinned(signal, async (signal) => {
            await client.updateInstructions(
              await listed(pubkey, signal),
              instructions,
              signal,
            );
          }),
      },
      // Background reads and writes: neither starts browser sign-in.
      welcome: {
        claim: ({ community, signal }) =>
          pinned(signal, (signal) => client.ownerWelcome(community, signal)),
        enqueue: ({ signal, ...welcome }) =>
          pinned(signal, (signal) =>
            client.enqueueOwnerWelcome(welcome, signal),
          ),
        firstJoin: ({ community, signal }) =>
          pinned(signal, (signal) => client.claimFirstJoin(community, signal)),
        reserveSolo: ({ signal, ...reservation }) =>
          pinned(signal, (signal) =>
            client.reserveOwnerSolo(reservation, signal),
          ),
      },
      // Read when Attention asks; never starts sign-in, so a signed-out
      // owner sees no remote attention until they sign in.
      attention: {
        read: ({ pubkey, community, signal }) =>
          pinned(signal, async (signal) =>
            client.attention(await resolve(pubkey, signal), community, signal),
          ),
        // One sign-in of one account on one server; none when signed out or
        // while the account cannot use remote agents.
        session: () => {
          try {
            const { account, revision } = session.credential();
            if (!account.canUseRemoteAgents) return undefined;
            return JSON.stringify([
              sessionTarget(session),
              account.subject,
              revision,
            ]);
          } catch {
            return undefined;
          }
        },
        subscribe: (listener) => session.subscribe(listener),
      },
      remove: ({ pubkey, signal }) =>
        pinned(signal, async (signal) => {
          await session.ensureSignedIn(signal);
          const saved = await resolve(pubkey, signal);
          await client.delete(saved, signal);
          if (saved.registration) clearRegistration(saved.registration);
          releaseAdoptions(saved.target, saved.subject);
        }),
    },
  };
}
