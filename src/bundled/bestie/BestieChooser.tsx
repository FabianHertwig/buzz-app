import { useEffect, useRef, useState } from "react";
import type { Agents } from "../../features/agents/service";
import type { RegisteredAgentType } from "../../features/agents/types";
import { randomAgentAvatar } from "../../features/agents/avatar-packs";
import { useAgentChoices } from "../../features/agents/use-choices";
import { useAgents } from "../../features/agents/react";
import { followProviderName } from "../../features/agents/provider-name";
import { wssOrigin } from "../../features/communities/destination";
import { useNamesRevision } from "../../features/identity-names/react";
import { matchPerson, peopleSearch } from "../../features/search/person-match";
import { avatarMedia } from "../../shared/avatar-source";
import { publicKeyLabels } from "../../shared/identity/public-key";
import type { RelaySession } from "../../features/relay/session";
import {
  chooseDefaultAgent,
  savedAgentStore,
} from "../../features/solo/default-agent";
import { BestieIcon } from "../../shared/design-system/icons";
import { Button } from "../../shared/design-system/ui/Button";
import { EmptyState } from "../../shared/design-system/ui/EmptyState";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { ChoiceRow } from "../../shared/design-system/ui/ChoiceRow";
import { Combobox } from "../../shared/design-system/ui/Combobox";
import { AgentCreateDialog } from "../agents/AgentCreateDialog";
import { RemoteBestieConfirm, remoteAgent } from "../agents/BestieChoice";
import {
  AdoptExistingAgent,
  completeAdoption,
} from "../../features/agents/adopt-existing-agent";
import { rememberFirstAgent } from "./FirstAgentWelcome";
import { FIRST_AGENT_NAME, ONBOARDING_INSTRUCTIONS } from "./onboarding";
import {
  holdBestie,
  selectableAfterRefresh,
  WELCOME_TIMEOUT_MS,
} from "./owner-welcome";
import { rememberWelcomedChat } from "./chat";
import { EmptyBestieAvatar } from "./EmptyBestieAvatar";
import {
  confirmedFirstJoin,
  firstAgentConfig,
  useFirstHostedType,
} from "./first-agent";

const message = (reason: unknown) =>
  reason instanceof Error ? reason.message : String(reason);
const anotherDevice =
  "Your agent from another device isn’t available yet. Try again.";
const chooseInstruction = "Choose an eligible agent or create a new one:";

/** The one Bestie selection owner, shared by first setup and stale-choice recovery. */
export function BestieChooser({
  session,
  scope,
  community,
  agents,
  title,
  description,
}: {
  session: RelaySession;
  scope: string;
  community?: string | undefined;
  agents: Agents;
  title?: string;
  description?: string;
}) {
  const choices = useAgentChoices(session, true, true);
  useNamesRevision(session.names, true);
  const { types } = useAgents(agents);
  const [search, setSearch] = useState("");
  const [creating, setCreating] = useState(false);
  const [firstCreation, setFirstCreation] = useState(false);
  const [selected, setSelected] = useState("");
  const [created, setCreated] = useState("");
  const reservation = useRef<{
    agent: string;
    confirmed: boolean;
    chat?: string | undefined;
    ungreeted?: boolean;
  }>({ agent: "", confirmed: false });
  const beforeCreating = useRef<(() => boolean) | undefined>(undefined);
  const adopting = useRef<AdoptExistingAgent | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [claiming, setClaiming] = useState(false);
  const [error, setError] = useState("");
  // An eligible owner's first agent is set up without their asking.
  // "asking" while the provider says whether this is a new customer's first
  // join; "declined" leaves first setup to the owner.
  const [automatic, setAutomatic] = useState<
    "idle" | "asking" | "running" | "failed" | "declined"
  >("idle");
  const settingUpNow = useRef(false);
  const hosted = useFirstHostedType(types);
  const [remote, setRemote] = useState<{
    pubkey: string;
    keepsCreated: boolean;
  }>();
  const dismissRemote = () => {
    setRemote(undefined);
    setSelected("");
    setCreated("");
    setError("");
  };
  const selectable = (pubkey: string) =>
    session.agentChoices
      .snapshot()
      .selectable.some((agent) => agent.pubkey === pubkey);
  const choose = async (
    pubkey: string,
    keepsCreated = false,
    confirmedRemote = false,
  ) => {
    if (saving) return;
    if (!keepsCreated) setCreated("");
    if (!selectable(pubkey)) {
      setSelected("");
      setError("That agent is no longer available. Choose another.");
      return;
    }
    if (!confirmedRemote && remoteAgent(agents.find(pubkey)?.place)) {
      setError("");
      setRemote({ pubkey, keepsCreated });
      return;
    }
    setSelected(pubkey);
    setSaving(true);
    setError("");
    try {
      // The claimed agent's greeted DM is kept before it is chosen, as the
      // claim it came from goes once it is.
      if (reservation.current.agent === pubkey)
        rememberGreeted(pubkey, reservation.current.chat);
      await chooseDefaultAgent(session, scope, pubkey);
      if (adopting.current?.pubkey === pubkey)
        completeAdoption(adopting.current);
      // Opened as Bestie, it ends any adoption of it saved before a restart.
      if (community)
        types
          .find((type) => type.key === agents.find(pubkey)?.type)
          ?.remote?.opened?.({ pubkey, community: wssOrigin(community) });
      if (reservation.current.agent === pubkey) retireLostRequest();
      setCreated("");
      setRemote(undefined);
    } catch (reason) {
      setSelected("");
      setError(message(reason));
    } finally {
      setSaving(false);
    }
  };
  const retry = async () => {
    if (refreshing) return;
    if (automatic === "failed" && !created) {
      if (hosted.status === "ready") void setUp(hosted.type);
      return;
    }
    setRefreshing(true);
    setError("");
    const unchanged = holdBestie(session, scope);
    try {
      await session.agentChoices.refresh(true, { fresh: true });
      const { agent, confirmed } = reservation.current;
      if (created && created === agent && !selectable(agent)) {
        // The provider may name another agent by now. With no claim yet, or
        // none that can be read, the confirmed winner stays and is tried again.
        const claimed = await claimedAgent();
        if (
          !(await continueWith(
            claimed,
            claimed?.agent === agent && confirmed,
            unchanged,
          ))
        )
          setError(anotherDevice);
      } else if (created && unchanged()) {
        rememberGreeted(created, reservation.current.chat);
        await choose(created, true, created === agent && confirmed);
      }
    } catch (reason) {
      setError(message(reason));
    } finally {
      setRefreshing(false);
    }
  };
  /** Its agent adopted, the first agent's request this device may have lost
   * for the same community no longer waits on anything. */
  const retireLostRequest = () => {
    if (!community) return;
    for (const { remote } of types)
      remote?.retire?.({ community: wssOrigin(community) });
  };
  /** The agent another device already started onboarding, and whether it is
   * available here yet. */
  const claimedAgent = async () => {
    if (!community) return undefined;
    const signal = AbortSignal.timeout(WELCOME_TIMEOUT_MS);
    for (const { remote } of types) {
      const claim = await remote?.welcome
        ?.claim({ community: wssOrigin(community), signal })
        .catch(() => undefined);
      if (claim)
        return {
          agent: claim.agent,
          chat: claim.solo ?? claim.channel,
          here: await selectableAfterRefresh(session, claim.agent).catch(
            () => false,
          ),
        };
    }
    return undefined;
  };
  /** Holds the chooser for the owner's first agent from another device, so
   * it offers only Try again until that agent is saved. */
  const reserve = (
    agent: string,
    confirmed: boolean,
    chat?: string,
    ungreeted = false,
  ) => {
    reservation.current = { agent, confirmed, chat, ungreeted };
    setCreated(agent);
  };
  /** Saves the chat the provider greeted the owner in, which a failed write
   * leaves for Try again to save. */
  const rememberGreeted = (agent: string, chat: string | undefined) => {
    const { ungreeted, agent: held } = reservation.current;
    // Its DM asks for the greeting, which the winning device may never have.
    if (ungreeted && held === agent && !rememberFirstAgent(scope, agent))
      throw new Error(
        "Your agent's greeting couldn’t be saved on this device. Try again.",
      );
    if (chat && !rememberWelcomedChat(scope, agent, chat))
      throw new Error(
        "Your chat with this agent couldn’t be saved on this device. Try again.",
      );
  };
  /** Continues with the agent the provider claimed for the owner, if any. */
  const continueWith = async (
    claimed: Awaited<ReturnType<typeof claimedAgent>>,
    confirmed = false,
    unchanged = () => true,
  ) => {
    if (!claimed) return false;
    followProviderName(scope, claimed.agent);
    reserve(claimed.agent, confirmed, claimed.chat);
    try {
      rememberGreeted(claimed.agent, claimed.chat);
    } catch (reason) {
      setError(message(reason));
      return true;
    }
    if (!claimed.here) setError(anotherDevice);
    // A Bestie chosen or removed meanwhile is newer, and stays.
    else if (unchanged()) await choose(claimed.agent, true, confirmed);
    return true;
  };
  /** Continues with the agent another device won the first-agent
   * reservation with, once it is available here, as it is the owner's
   * already-authorized first agent. */
  const adopt = async (adopted: AdoptExistingAgent) => {
    const winner = adopted.pubkey;
    adopting.current = adopted;
    setCreating(false);
    followProviderName(scope, winner);
    reserve(winner, true, adopted.channel, true);
    setRefreshing(true);
    setError("");
    const unchanged = beforeCreating.current ?? holdBestie(session, scope);
    try {
      rememberGreeted(winner, adopted.channel);
      if (!(await selectableAfterRefresh(session, winner)))
        setError(anotherDevice);
      // A Bestie chosen or removed meanwhile is newer, and stays, leaving the
      // adoption pending until the winner opens.
      else if (unchanged()) await choose(winner, true, true);
    } catch (reason) {
      setError(message(reason));
    } finally {
      setRefreshing(false);
    }
  };
  /** Saves the agent just created here as Bestie once it can be chosen. */
  const handOff = (pubkey: string, first: boolean, confirmed = false) => {
    if (first) rememberFirstAgent(scope, pubkey);
    if (confirmed) reserve(pubkey, true);
    else setCreated(pubkey);
    setRefreshing(true);
    setError("");
    return session.agentChoices
      .refresh(true, { fresh: true })
      .then(() => choose(pubkey, true, confirmed))
      .catch((reason) => setError(message(reason)))
      .finally(() => setRefreshing(false));
  };
  /** Sets up the owner's first agent on `type`: the one the provider already
   * holds for them, else a new one, opened as Bestie without asking. */
  const setUp = async (type: RegisteredAgentType) => {
    if (settingUpNow.current) return;
    settingUpNow.current = true;
    setAutomatic("asking");
    setError("");
    const unchanged = holdBestie(session, scope);
    try {
      if (!community || !(await confirmedFirstJoin(type, community))) {
        setAutomatic("declined");
        return;
      }
      // A choice made or removed meanwhile is the owner's, and stays.
      if (!unchanged()) return setAutomatic("declined");
      setAutomatic("running");
      const claimed = await claimedAgent();
      if (await continueWith(claimed, true, unchanged))
        return setAutomatic("idle");
      // An owner with an agent the provider does not hold chooses it.
      if (!unchanged() || choices.identities.length)
        return setAutomatic("declined");
      beforeCreating.current = unchanged;
      const agent = await agents
        .create({
          type: type.key,
          name: FIRST_AGENT_NAME,
          picture: randomAgentAvatar().url,
          config: await firstAgentConfig(
            type,
            AbortSignal.timeout(WELCOME_TIMEOUT_MS),
          ),
          firstAgent: true,
          ...(community ? { community } : {}),
        })
        .catch((reason: unknown) => {
          if (reason instanceof AdoptExistingAgent) return reason;
          throw reason;
        });
      setAutomatic("idle");
      if (agent instanceof AdoptExistingAgent) await adopt(agent);
      else await handOff(agent.pubkey, true, true);
    } catch (reason) {
      setError(message(reason));
      setAutomatic("failed");
    } finally {
      settingUpNow.current = false;
    }
  };
  const available = choices.selectable;
  const keys = available.map((agent) => agent.pubkey);
  const names = session.names?.scope(keys);
  const keyLabels = publicKeyLabels(keys);
  const items = available.map((agent) => ({
    ...agent,
    label: names?.(agent.pubkey)?.name ?? agent.managedName ?? agent.name,
    keyLabel: keyLabels.get(agent.pubkey),
  }));
  const pending =
    choices.pending ||
    choices.archives.status === "idle" ||
    choices.archives.status === "loading";
  const reserved = !!created && created === reservation.current.agent;
  const shownError = error || choices.error || choices.archives.error;
  const settled =
    choices.complete &&
    ["ready", "unavailable"].includes(choices.archives.status) &&
    !pending &&
    !shownError &&
    !created &&
    !refreshing;
  const firstAgent =
    settled &&
    !available.length &&
    (automatic === "idle" || automatic === "declined");
  const first = firstAgent && !choices.identities.length && !title;
  // Only an owner who never chose, or removed, a Bestie is set up without
  // asking.
  const automaticFirst =
    settled &&
    !title &&
    automatic === "idle" &&
    !savedAgentStore(session, scope).recorded() &&
    hosted.status !== "none";
  const checking = automatic === "asking" || automaticFirst;
  const settingUp = automatic === "running" || automatic === "failed";
  // biome-ignore lint/correctness/useExhaustiveDependencies: setUp reads this render's state; the conditions decide when it starts.
  useEffect(() => {
    if (automaticFirst && hosted.status === "ready") void setUp(hosted.type);
  }, [automaticFirst, hosted]);
  return (
    <>
      <EmptyState
        icon={
          firstAgent || settingUp || checking ? (
            <EmptyBestieAvatar />
          ) : (
            <BestieIcon />
          )
        }
        title={
          title ??
          (checking
            ? "Getting started"
            : settingUp
              ? automatic === "failed"
                ? "Your agent isn’t ready yet"
                : "Setting up your agent"
              : firstAgent
                ? "Create your first agent"
                : "Choose your agent")
        }
        description={
          description ??
          (checking
            ? "Checking your account…"
            : settingUp
              ? automatic === "failed"
                ? "Try again to finish setting up your agent."
                : "Your agent will be ready in a moment."
              : firstAgent
                ? "Buzz is better with your agents. Create one to get started."
                : "Choose the agent you want close at hand. It gets a pinned chat and is selected for new Solo chats.")
        }
        action={
          <div className="flex w-full max-w-sm flex-col items-center gap-3">
            {settingUp && automatic !== "failed" && (
              <p className="m-0 text-body-sm text-muted" role="status">
                Getting your agent ready…
              </p>
            )}
            {!firstAgent &&
              !settingUp &&
              !checking &&
              !available.length &&
              !pending && (
                <p className="m-0 text-body-sm text-secondary">
                  {chooseInstruction}
                </p>
              )}
            {(available.length > 0 || pending) && (
              <Combobox.Root
                items={items}
                value={items.find((agent) => agent.pubkey === selected) ?? null}
                itemToStringLabel={(agent) => agent.label}
                itemToStringValue={(agent) => agent.pubkey}
                isItemEqualToValue={(a, b) => a.pubkey === b.pubkey}
                filter={(agent, query) =>
                  !!matchPerson(agent.label, query, peopleSearch) ||
                  !!matchPerson(
                    agent.managedName ?? agent.name,
                    query,
                    peopleSearch,
                  )
                }
                inputValue={search}
                onInputValueChange={setSearch}
                onOpenChange={(open) => {
                  if (open) setSearch("");
                }}
                autoHighlight
                disabled={saving || refreshing || !available.length}
                onValueChange={(agent) => {
                  if (agent) void choose(agent.pubkey);
                }}
              >
                <Combobox.Trigger
                  label={chooseInstruction}
                  disabled={saving || refreshing || !available.length}
                >
                  {items.find((agent) => agent.pubkey === selected)?.label ??
                    (pending && !available.length
                      ? "Loading agents…"
                      : "Choose your agent")}
                </Combobox.Trigger>
                <Combobox.Popup
                  search
                  size="compact"
                  side="bottom"
                  collisionAvoidance={{ side: "none", align: "shift" }}
                  empty="No matching agents."
                >
                  <Combobox.List>
                    {(agent: (typeof items)[number]) => (
                      <Combobox.Item
                        key={agent.pubkey}
                        value={agent}
                        aria-label={`${agent.label} ${agent.keyLabel ?? ""}`.trim()}
                      >
                        <ChoiceRow
                          label={agent.label}
                          description={agent.keyLabel}
                          leading={
                            <Avatar
                              alt=""
                              fallback={agent.label}
                              src={avatarMedia(agent.avatar, session.media)}
                              size="large"
                              shape="squircle"
                            />
                          }
                        />
                      </Combobox.Item>
                    )}
                  </Combobox.List>
                </Combobox.Popup>
              </Combobox.Root>
            )}
            {!firstAgent &&
              !settingUp &&
              !checking &&
              !available.length &&
              !pending &&
              !shownError && (
                <p className="m-0 text-body-sm text-muted" role="status">
                  You don’t have an eligible agent in this community yet.
                </p>
              )}
            {saving && (
              <p className="m-0 text-body-sm text-muted" role="status">
                {reserved ? "Opening your agent…" : "Saving your agent…"}
              </p>
            )}
            {shownError && !remote && (
              <p className="m-0 text-body-sm text-danger" role="alert">
                {shownError}
              </p>
            )}
            <div className="flex flex-wrap justify-center gap-2">
              {!reserved && !settingUp && !checking && (
                <Button
                  variant={available.length ? "outline" : "prominent"}
                  size={available.length ? "sm" : "md"}
                  loading={claiming}
                  disabled={saving || refreshing || claiming}
                  onClick={async () => {
                    if (first) {
                      setClaiming(true);
                      const claimed = await claimedAgent().finally(() =>
                        setClaiming(false),
                      );
                      if (await continueWith(claimed)) return;
                    }
                    setFirstCreation(first);
                    setCreating(true);
                  }}
                >
                  {firstAgent ? "Create an agent" : "Create agent"}
                </Button>
              )}
              {(choices.error ||
                choices.archives.error ||
                created ||
                automatic === "failed") && (
                <Button
                  variant="outline"
                  size="sm"
                  loading={refreshing}
                  disabled={saving || refreshing}
                  onClick={() => void retry()}
                >
                  Try again
                </Button>
              )}
            </div>
          </div>
        }
      />
      {remote && (
        <RemoteBestieConfirm
          name={
            items.find((agent) => agent.pubkey === remote.pubkey)?.label ??
            "this agent"
          }
          pending={saving}
          error={error}
          onClose={dismissRemote}
          onConfirm={() =>
            void choose(remote.pubkey, remote.keepsCreated, true)
          }
        />
      )}
      {creating && (
        <AgentCreateDialog
          agents={agents}
          types={types}
          community={community}
          hostedInstructions={
            firstCreation ? ONBOARDING_INSTRUCTIONS : undefined
          }
          hostedName={firstCreation ? FIRST_AGENT_NAME : undefined}
          firstAgent={firstCreation ? true : undefined}
          onCreating={() => {
            beforeCreating.current = holdBestie(session, scope);
          }}
          onAdopted={(winner) => void adopt(winner)}
          onClose={() => setCreating(false)}
          onCreated={(agent) => {
            setCreating(false);
            void handOff(agent.pubkey, firstCreation);
          }}
        />
      )}
    </>
  );
}
