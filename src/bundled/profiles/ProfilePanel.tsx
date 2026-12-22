import { useAvatarsStill } from "../../features/agents/PackedAgentAvatar";
import { SurfaceButton } from "../../shared/design-system/ui/SurfaceButton";
import { StillFrame } from "../../shared/design-system/ui/StillFrame";
import {
  otherVerifiedName,
  verifiedLabel,
} from "../../features/profiles/name-preference";
import { CheckCircleIcon } from "../../shared/design-system/icons";
import { abbreviatedPublicKey } from "../../shared/identity/public-key";
import { ProfileCopyField } from "./ProfilePublicMetadata";
import { ProfileHeaderTime } from "../../features/profiles/ProfileHeaderTime";
import { createPortal } from "react-dom";
import { ProfileTimeRows, ProfileInfoBento } from "./ProfileInfoBento";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { historyPresentation } from "../../features/agents/history-presentation";
import {
  profileHistoryActive,
  profileHistoryRoute,
  profileHistoryTarget,
} from "../../features/profiles/target";
import { useProfileMessage } from "../../features/profiles/useProfileMessage";
import {
  AgentSaveState,
  DiscardChanges,
  useAgentSaveReports,
} from "../../features/agents/AgentSaveButton";
import { AgentDetails } from "../agents/AgentDetails";
import { AgentMessageButton } from "../agents/AgentMessageButton";
import { useAgents } from "../../features/agents/react";
import {
  usePanelTabHost,
  usePanelTabTitle,
} from "../../features/panels/PanelWorkspace";
import { useAgentOwnerEvidence } from "../../features/profiles/useAgentOwnerEvidence";
import { ProfileStatusBubble } from "../../features/profiles/ProfileStatusBubble";
import { StatusEditor } from "../../features/user-status/StatusEditor";
import { useStatusEditor } from "../../features/user-status/useStatusEditor";
import { useUserStatus } from "../../features/user-status/useUserStatus";
import { ProfilePublicMetadata } from "./ProfilePublicMetadata";
import { relayOrigin } from "../../features/communities/destination";
import type { Navigation } from "../../features/navigation/controller";
import { ProfileChannels } from "./ProfileChannels";
import { useChannelIdentityNames } from "../../features/identity-names/react";
import { usePresenceStatus } from "../../features/presence/react";
import {
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useLayoutEffect,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { openFromPanel, PanelPane } from "../../features/panels/opening-pane";
import { RobotIcon, XIcon } from "../../shared/design-system/icons/index";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { AgentAvatar } from "../../features/agents/AgentAvatar";
import { TranscriptFocus } from "../../features/agents/ActivityTranscript";
import { useKnownAgentPubkeys } from "../../features/agents/use-known";
import { Button } from "../../shared/design-system/ui/Button";
import { Tabs } from "../../shared/design-system/ui/Tabs";
import type { PanelProps } from "../../features/panels/service";
import {
  claimProfileTranscript,
  claimTranscriptFocus,
  profileActivityViewKey,
  profileTranscriptInvocation,
  profileTranscriptRequest,
  readerInputs,
  subscribeProfileTranscripts,
  profileAgentHint,
  profilePanelKey,
  profileTarget,
  type TranscriptInvocation,
} from "../../features/profiles/target";
import { formatPublicKey } from "../../shared/identity/public-key";
import { selectProfiles } from "../../features/relay/profile-selection";
import {
  useProfileGeneration,
  useRelayConnection,
} from "../../features/relay/react";
import type { RelayData } from "../../features/relay/service";
import type { RelaySession } from "../../features/relay/session";
import { ProfileAgentIdentity } from "./ProfileAgentIdentity";
import { ProfileArchiveNotice } from "./ProfileArchiveNotice";
import styles from "./Profiles.module.css";
import { ProfileBackdrop } from "../../features/profiles/ProfileBackdrop";
import hero from "../../features/profiles/ProfileHero.module.css";
import { PreferenceRow } from "../../shared/design-system/ui/PreferenceRow";
import { SettingsGroup } from "../../shared/design-system/ui/SettingsGroup";
import { AgentDelete } from "../../features/agents/AgentManage";
import { useAgent, useChannelChoices } from "../../features/agents/react";
import type {
  Agents,
  AgentViewProps,
  TranscriptRequest,
} from "../../features/agents/service";
import type { CommunityReader } from "../../features/communities/service";
import { agentSections } from "../../features/agents/tabs";
import type { ConversationExtensions } from "../../features/conversation/contracts";
import { useAgentSettingsHost } from "../agents/AgentSettingsHost";
import { conversationOpener } from "../agents/routes";
import { buzzLinkTarget } from "../../features/navigation/buzz-links";
import type { NavigationScope } from "../../features/navigation/targets";
import { avatarMedia, avatarSource } from "../../shared/avatar-source";

const PhotoButton = motion.create(SurfaceButton);
const noSubscribe = () => () => {};
const emptyAgentTypes = Object.freeze([]);
/** This session's community, which targets opened from the panel stay in. */
function panelCommunity(scope: string | undefined, viewer: string | undefined) {
  if (!scope || !viewer || !scope.endsWith(`:${viewer}`)) return undefined;
  try {
    return {
      viewer,
      communityOrigin: relayOrigin(scope.slice(0, -(viewer.length + 1))),
    };
  } catch {
    // This session has no usable navigation scope.
    return undefined;
  }
}

/** The conversation the profile was opened from. Agents keep a Solo chat or
 * a DM as one conversation, so a message's thread there is not its own. */
function openedFrom(
  session: RelaySession,
  context: PanelProps["context"],
  invocation?: TranscriptInvocation,
): AgentViewProps["conversation"] {
  if (!context) return undefined;
  if (invocation?.channelId === context.channelId)
    return { ...invocation, invocation: true };
  const kind = session.channels
    .list()
    .channels.find((item) => item.id === context.channelId)?.channelType;
  const whole = kind === "solo" || kind === "dm";
  return {
    channelId: context.channelId,
    ...(context.rootId && !whole && { rootId: context.rootId }),
  };
}

/** Optional Info composition for a panel specializing canonical person profiles. */
export type PersonProfileInfoContent = {
  renderPersonInfo?: ((content: ReactNode) => ReactNode) | undefined;
};
const plainInfo = (content: ReactNode) => content;

export function ProfilePanel({
  relay,
  target,
  context,
  navigation,
  agents,
  communities,
  linkRenderers,
  close,
  renderPersonInfo,
}: PanelProps &
  PersonProfileInfoContent & {
    relay: RelayData;
    navigation?: Navigation;
    /** Agents show their type's tabs. */
    agents?: Agents;
    communities?: CommunityReader | undefined;
    linkRenderers?: ConversationExtensions["links"] | undefined;
  }) {
  const connection = useRelayConnection(relay);
  const activityKey = profileActivityViewKey(target);
  const opening = activityKey ? "activity" : "info";
  // Asked once per opening. This profile takes the opening as soon as it is
  // shown, even on another section, so remounting with the channel finds
  // nothing to reopen; changing sections back after it was offered does not
  // ask again either.
  const asked = useSyncExternalStore(subscribeProfileTranscripts, () =>
    activityKey ? profileTranscriptRequest(target) : undefined,
  );
  const contextPlace = context
    ? JSON.stringify([context.channelId, context.rootId])
    : undefined;
  const [held, setHeld] = useState<{
    opening: number;
    activityKey: string | undefined;
    contextPlace: string | undefined;
    invocation: TranscriptInvocation | undefined;
  }>();
  const [offered, setOffered] = useState(0);
  // The latest opening's message, until its transcript has shown it.
  const [focus, setFocus] = useState<{
    opening: number;
    events: readonly string[];
    inputs: number;
  }>();
  // biome-ignore lint/correctness/useExhaustiveDependencies: each new opening is claimed.
  useEffect(() => {
    const invocation = profileTranscriptInvocation(target);
    const claimed = claimProfileTranscript(target);
    if (claimed === undefined) return;
    setHeld({ opening: claimed, activityKey, contextPlace, invocation });
    const events = claimTranscriptFocus(claimed);
    // Claimed as it opens: presses and keys from here on are the reader's own.
    setFocus(events && { opening: claimed, events, inputs: readerInputs() });
  }, [asked, target]);
  const shown = useMemo(
    () =>
      focus && {
        events: focus.events,
        inputs: focus.inputs,
        done: () =>
          setFocus((current) =>
            current?.opening === focus.opening ? undefined : current,
          ),
      },
    [focus],
  );
  const pending = asked ?? held?.opening;
  const request =
    pending !== undefined && pending > offered ? pending : undefined;
  const initialTranscript = useMemo(
    () =>
      request === undefined
        ? undefined
        : {
            opening: request,
            done: () => setOffered((last) => Math.max(last, request)),
          },
    [request],
  );
  const pubkey = profilePanelKey(target) ?? activityKey;
  const owned = useAgent(agents, pubkey ?? "");
  const pane = useContext(PanelPane);
  if (!pubkey) return <p>Unsupported profile.</p>;
  if (connection.status !== "ready")
    return <p>Connect to a community to view this profile.</p>;
  const invocation =
    asked !== undefined
      ? profileTranscriptInvocation(target)
      : held?.activityKey === activityKey && held?.contextPlace === contextPlace
        ? held?.invocation
        : undefined;
  const conversation = openedFrom(connection.session, context, invocation);
  // An agent's activity opens a turn's conversation in this community, as a
  // link in this panel does: beside it when it sits in a pane.
  const openConversation = conversationOpener(
    navigation,
    panelCommunity(connection.scope, connection.viewer),
    (navigator, opening) => openFromPanel(navigator, opening, pane),
  );
  const owner =
    agents &&
    owned &&
    owned.agent.owner === connection.viewer &&
    !owned.agent.unfinished &&
    owned.agent.place !== "elsewhere";
  return (
    <TranscriptFocus.Provider value={shown}>
      {owner ? (
        <OwnedAgentProfile
          linkRenderers={linkRenderers}
          target={target}
          key={`${connection.scope}:${connection.generation}:${pubkey}:${opening}`}
          agents={agents}
          communities={communities}
          initialActivity={!!activityKey}
          initialTranscript={initialTranscript}
          pubkey={pubkey}
          relay={relay}
          session={connection.session}
          scope={panelCommunity(connection.scope, connection.viewer)}
          navigation={navigation}
          context={context}
          conversation={conversation}
          openConversation={openConversation}
          close={close}
        />
      ) : (
        <ProfileDetails
          renderPersonInfo={renderPersonInfo}
          linkRenderers={linkRenderers}
          key={`${connection.scope}:${connection.generation}:${pubkey}:${opening}`}
          initialTab={activityKey ? "activity" : "info"}
          initialTranscript={initialTranscript}
          session={connection.session}
          pubkey={pubkey}
          agentHint={profileAgentHint(target) || !!activityKey}
          context={context}
          conversation={conversation}
          navigation={navigation}
          agents={agents}
          communities={communities}
          scope={connection.scope}
          viewer={connection.viewer}
          openConversation={openConversation}
          close={close}
        />
      )}
    </TranscriptFocus.Provider>
  );
}
function OwnedAgentProfile({
  linkRenderers,
  target,
  agents,
  communities,
  initialActivity,
  initialTranscript,
  pubkey,
  relay,
  session,
  scope,
  navigation,
  context,
  conversation,
  openConversation,
  close,
}: {
  target: string;
  linkRenderers: ConversationExtensions["links"] | undefined;
  agents: Agents;
  communities: CommunityReader | undefined;
  initialActivity: boolean;
  initialTranscript: TranscriptRequest | undefined;
  pubkey: string;
  relay: RelayData;
  session: RelaySession;
  scope: NavigationScope | undefined;
  navigation: Navigation | undefined;
  context: PanelProps["context"];
  conversation: AgentViewProps["conversation"];
  openConversation: AgentViewProps["openConversation"];
  close(): void;
}) {
  const { types } = useAgents(agents);
  const owned = useAgent(agents, pubkey);
  const channels = useChannelChoices(session.channels);
  // Unsaved edits are asked about before a link replaces this profile.
  const [unsaved, reportUnsaved] = useAgentSaveReports();
  const [leaving, setLeaving] = useState<string>();
  const pane = useContext(PanelPane);
  // Follow the entry: the panel renders for its own changes, not its host's.
  useSyncExternalStore(navigation?.subscribe ?? noSubscribe, () =>
    JSON.stringify(navigation?.snapshot().entry),
  );
  if (leaving && !unsaved.dirty) setLeaving(undefined);
  // A host that opens the link as a new tab keeps this one, so discarded
  // edits are reset here rather than by leaving.
  const [discards, setDiscards] = useState(0);
  if (!owned) return null;
  const address = navigation?.snapshot().entry.target;
  const conversationTarget = (link: string) => {
    const target = scope && buzzLinkTarget(link, scope);
    return target?.kind === "conversation" ? target : undefined;
  };
  const go = (link: string) => {
    const target = conversationTarget(link);
    if (target && navigation) {
      openFromPanel(navigation, target, pane);
      return true;
    }
    return (context?.push ?? context?.open)?.(link);
  };
  const openLink = (link: string) => {
    if (!context?.canOpen(link) && !(navigation && conversationTarget(link)))
      return false;
    if (!unsaved.saving && !unsaved.dirty) return !!go(link);
    if (!unsaved.saving) setLeaving(link);
    return false;
  };
  return (
    <AgentSaveState value={reportUnsaved}>
      <AgentDetails
        key={discards}
        historyPresentation={
          navigation &&
          address?.kind === "conversation" &&
          address.detail?.target === target
            ? historyPresentation(
                navigation,
                profileHistoryRoute(target),
                (selected) => ({
                  ...address,
                  detail: {
                    ...address.detail,
                    target: profileHistoryTarget(target, selected),
                  },
                }),
                profileHistoryActive(target),
              )
            : undefined
        }
        agents={agents}
        communities={communities}
        agent={owned.agent}
        type={owned.type}
        types={types}
        channels={channels}
        memories={session.agentMemories}
        memoryLinks={{ session, registry: linkRenderers, open: openLink }}
        onRemoved={close}
        initialActivity={initialActivity}
        initialTranscript={initialTranscript}
        close={close}
        openConversation={openConversation}
        openLink={context && openLink}
        canOpenLink={context && ((link) => context.canOpen(link))}
        conversation={conversation}
        notice={(hidden) => (
          <ProfileArchiveNotice
            session={session}
            pubkey={pubkey}
            canOpen={context && ((link) => context.canOpen(link))}
            open={openLink}
            hidden={hidden}
          />
        )}
        messageAction={(variant) => (
          <AgentMessageButton
            variant={variant}
            pubkey={pubkey}
            relay={relay}
            navigator={navigation}
            navigation={undefined}
          />
        )}
        openSettings={
          navigation &&
          ((section) =>
            void navigation.open({ version: 1, kind: "settings", section }))
        }
      />
      {leaving && (
        <DiscardChanges
          description={`Your unsaved changes to ${owned.agent.name} will be lost.`}
          onKeep={() => setLeaving(undefined)}
          onDiscard={() => {
            setLeaving(undefined);
            setDiscards((count) => count + 1);
            go(leaving);
          }}
        />
      )}
    </AgentSaveState>
  );
}

function ProfileDetails({
  linkRenderers,
  initialTab,
  initialTranscript,
  agentHint,
  session,
  pubkey,
  context,
  conversation,
  navigation,
  agents,
  communities,
  scope,
  viewer,
  openConversation,
  close,
  renderPersonInfo = plainInfo,
}: PersonProfileInfoContent & {
  agents: Agents | undefined;
  linkRenderers: ConversationExtensions["links"] | undefined;
  communities: CommunityReader | undefined;
  initialTab: "info" | "activity";
  initialTranscript: TranscriptRequest | undefined;
  agentHint: boolean;
  session: RelaySession;
  pubkey: string;
  context: PanelProps["context"];
  conversation: AgentViewProps["conversation"];
  navigation: Navigation | undefined;
  scope: string | undefined;
  viewer: string | undefined;
  openConversation: AgentViewProps["openConversation"];
  close(): void;
}) {
  const selection = useMemo(
    () => selectProfiles(session.profiles, [pubkey]),
    [session.profiles, pubkey],
  );
  const profiles = useSyncExternalStore(
    selection.subscribe,
    selection.snapshot,
    selection.snapshot,
  );
  const profile = profiles.get(pubkey);
  const verificationDate = profile?.verified
    ? new Date(profile.verified.verifiedAt * 1000)
    : undefined;
  const verificationIso =
    verificationDate && Number.isFinite(verificationDate.getTime())
      ? verificationDate.toISOString()
      : undefined;

  const [status, setStatus] = useState<"loading" | "ready" | "error">(
    "loading",
  );
  const [attempt, retry] = useState(0);
  // Retry stays mounted and focusable while its own read is pending.
  const [retrying, setRetrying] = useState(false);
  const retryButton = useRef<HTMLButtonElement>(null);
  const [retryFocused, setRetryFocused] = useState(false);
  const [tab, setTab] = useState<
    "info" | "activity" | "channels" | `agent:${string}`
  >(initialTab);
  const versionHistoryPanel = useRef<HTMLDivElement>(null);
  const [focusVersionHistory, setFocusVersionHistory] = useState(false);
  // A new transcript request shows Activity, as choosing its tab would.
  const opening = initialTranscript?.opening;
  const [asked, setAsked] = useState(opening);
  if (opening !== asked) {
    setAsked(opening);
    if (opening !== undefined) setTab("activity");
  }
  // An agent's sections come from its type and the app, not the harness.
  const plugin = useAgent(agents, pubkey);
  const agentTypes = useSyncExternalStore(
    agents?.subscribe ?? noSubscribe,
    agents?.types ?? (() => emptyAgentTypes),
    () => emptyAgentTypes,
  );
  const settings = useAgentSettingsHost({
    agents,
    agent: plugin?.agent,
    type: plugin?.type,
    types: agentTypes,
  });
  const sections =
    settings.agent && agents
      ? agentSections({
          agents,
          agent: settings.agent,
          type: settings.type,
          memories: session.agentMemories,
          memoryLinks: {
            session,
            registry: linkRenderers,
            open: (url) => !!context?.open(url),
          },
          communities,
          conversation,
          initialTranscript,
          close,
          openVersionHistory:
            tab === "agent:settings"
              ? undefined
              : () => {
                  setTab("agent:settings");
                  setFocusVersionHistory(true);
                },
          ...(openConversation && { openConversation }),
          ...(settings.settingsHost
            ? { settingsHost: settings.settingsHost }
            : {}),
        })
      : [];
  // Opened for activity, an agent shows its type's Activity tab (its
  // sessions), or its first tab when its type has none.
  const typeActivity = sections.find((item) => item.value === "agent:activity");
  const requestedTab =
    tab === "activity" ? ((typeActivity ?? sections[0])?.value ?? "info") : tab;
  const section = sections.find((item) => item.value === requestedTab);
  const tabHost = usePanelTabHost();
  const tabbed = !!tabHost;
  const region = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!tabbed) region.current?.focus();
  }, [tabbed]);
  const profileGeneration = useProfileGeneration(session.profiles);
  // Each target/session owns this completion; shared data work remains session-owned.
  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt is explicit recovery; a purge generation rereads.
  useEffect(() => {
    let active = true;
    // A purge reread must not unmount a focused Retry: keep it pending, and
    // let success hand its focus to the stable region as an explicit retry does.
    if (document.activeElement === retryButton.current) setRetrying(true);
    setStatus("loading");
    void session.profiles.ensure([pubkey]).then(
      () => {
        if (!active) return;
        setStatus("ready");
        setRetrying(false);
      },
      () => {
        if (!active) return;
        setStatus("error");
        setRetrying(false);
      },
    );
    return () => {
      active = false;
    };
  }, [session, pubkey, attempt, profileGeneration]);
  const agentPubkeys = useKnownAgentPubkeys(session, profiles);
  const presence = usePresenceStatus(session.presence, pubkey, true);
  const presenceLabel =
    presence === "unknown"
      ? undefined
      : presence === "online"
        ? "Online"
        : presence === "away"
          ? "Away"
          : "Offline";
  const knownAgent = agentPubkeys.has(pubkey);
  // Navigation can conservatively identify an agent; it grants no private control.
  const displayAgent = knownAgent || agentHint;
  const ownership = useAgentOwnerEvidence(
    session,
    knownAgent ? pubkey : undefined,
    attempt,
  );
  const verifiedOwner = ownership.owner;
  // A read that finds no profile is an answer, not a failure: it shows no
  // notice and no retry. A failed read is reported unless kind-0 metadata is
  // already shown; a verified overlay can exist while its kind-0 read failed.
  const reportsFailure = !profile || !!profile.verified;
  const readFailed = status === "error" && reportsFailure;
  const readPending = status === "loading" && reportsFailure;
  // The owner check reads the agent's signed profile on its own, so it can
  // fail beside a profile that loaded or was never set. Its alert and Retry
  // wait for a profile read whose failure would be reported, so only one of
  // the two alerts is ever announced, and never beside "Loading profile…".
  // A pending retry states no reason.
  const ownerUnconfirmed =
    ownership.failed && !readPending && !readFailed && !retrying;
  // The owner check rereads on its own, as after a reconnect, and an explicit
  // retry rereads it too. A focused Retry stays mounted and busy until that
  // read settles, so the reread cannot take its focus away.
  const ownerRechecking =
    retryFocused && !readFailed && ownership.status === "loading";
  const offerRetry =
    readFailed || retrying || ownerUnconfirmed || ownerRechecking;
  // Retry unmounts once nothing is left to retry; hand its focus to the
  // stable region rather than the document body.
  useLayoutEffect(() => {
    if (offerRetry || !retryFocused) return;
    setRetryFocused(false);
    const active = document.activeElement;
    if (!active || active === document.body) region.current?.focus();
  }, [offerRetry, retryFocused]);
  const selectedTab =
    requestedTab.startsWith("agent:") && !section ? "info" : requestedTab;
  useEffect(() => {
    if (!focusVersionHistory) return;
    if (selectedTab === "agent:settings")
      versionHistoryPanel.current
        ?.querySelector<HTMLButtonElement>(
          'button[aria-label="Previous versions"]',
        )
        ?.focus();
    setFocusVersionHistory(false);
  }, [focusVersionHistory, selectedTab]);
  const community = panelCommunity(scope, viewer);
  const communityOrigin = community?.communityOrigin;
  const npub = profileTarget(pubkey)?.slice(6) ?? pubkey;
  const identityName = useChannelIdentityNames(session, context?.channelId);
  const name = identityName(
    pubkey,
    profile?.name ??
      (displayAgent ? "Unknown agent" : (formatPublicKey(pubkey) ?? pubkey)),
  );
  const [identityOpen, setIdentityOpen] = useState(false);
  const compactIdentity = !displayAgent && !!profile?.verified;
  const showIdentity = !compactIdentity || identityOpen;
  const otherName =
    profile?.verified &&
    (otherVerifiedName(verifiedLabel(profile.verified), profile.verified) ??
      `@${profile.verified.username}`);
  // The portrait is 5rem (at most 240 device px), so the relay's 320 px
  // thumbnail already covers it and reuses the URL message rows have loaded.
  const picture = avatarMedia(profile?.picture, session.media) ?? null;
  const tabAvatar = useMemo(
    () => (
      <Avatar
        src={picture}
        alt=""
        fallback={name}
        size="fill"
        shape={knownAgent ? "squircle" : "circle"}
      />
    ),
    [picture, name, knownAgent],
  );
  usePanelTabTitle(name, tabAvatar);
  // Targets opened from this panel stay in its community.
  const scoped =
    navigation && community ? { navigation, scope: community } : undefined;
  const {
    available: canMessage,
    opening: openingMessage,
    error: messageError,
    open: openMessage,
  } = useProfileMessage({
    session,
    pubkey,
    viewer,
    agent: displayAgent,
    enabled: !!scoped,
    onOpened(link) {
      const target = scoped && buzzLinkTarget(link, scoped.scope);
      if (target) void scoped.navigation.open(target);
    },
  });
  const canEdit = !!scoped && viewer === pubkey;
  // Settings edits the selected community's profile, so bind it to this one.
  const editProfile = () =>
    void scoped?.navigation.open({
      version: 1,
      kind: "settings",
      section: "profile",
      scope: scoped.scope,
    });
  // This panel's session is its community's, so the status saves there.
  const statusEditor = useStatusEditor(session, viewer);
  const statusButton = useRef<HTMLButtonElement>(null);
  const userStatus = useUserStatus(session.statuses, pubkey);
  const canSetStatus =
    !!scope && viewer === pubkey && session.statuses.writable;

  const [photoRequested, setPhotoOpen] = useState(false);
  const [photoHost, setPhotoHost] = useState<HTMLElement>();
  const photoOpen = photoRequested && !!picture && !!photoHost;
  const [photoBounds, setPhotoBounds] = useState<{
    top: number;
    left: number;
    width: number;
    height: number;
  }>();
  useLayoutEffect(() => {
    if (!photoRequested || !region.current) return;
    if (!picture) {
      setPhotoOpen(false);
      setPhotoHost(undefined);
      region.current.focus({ preventScroll: true });
      return;
    }
    let viewport = region.current.parentElement;
    while (
      viewport &&
      !/(auto|scroll)/.test(getComputedStyle(viewport).overflowY)
    ) {
      viewport = viewport.parentElement;
    }
    if (!viewport) {
      setPhotoOpen(false);
      setPhotoHost(undefined);
      region.current.focus({ preventScroll: true });
      return;
    }
    // In a flow dialog the panel grows with its rows. The dialog owns
    // scrolling and must also contain the portal for modal focus.
    const dialog = viewport.closest<HTMLElement>('[role="dialog"]');
    const scroller =
      dialog && /^(auto|scroll)$/.test(getComputedStyle(dialog).overflowY)
        ? dialog
        : viewport;
    const host =
      scroller === dialog ? scroller : (scroller.parentElement ?? scroller);
    // The viewer covers the sticky dialog header. Preserve its space so
    // opening the photo does not resize the dialog or shift the scroll position.
    const header =
      scroller === dialog
        ? dialog.querySelector<HTMLElement>(":scope > header")
        : null;
    const previousHeader = header && {
      inert: header.inert,
      visibility: header.style.visibility,
    };
    if (header) {
      header.inert = true;
      header.style.visibility = "hidden";
    }
    setPhotoHost(host);
    const position = host.style.position;
    if (getComputedStyle(host).position === "static")
      host.style.position = "relative";
    const overflow = scroller.style.overflowY;
    const scrollTop = scroller.scrollTop;
    const update = () => {
      const rect = scroller.getBoundingClientRect();
      const origin = host.getBoundingClientRect();
      setPhotoBounds({
        top:
          host === scroller
            ? host.scrollTop
            : rect.top - origin.top - host.clientTop + host.scrollTop,
        left:
          host === scroller
            ? host.scrollLeft
            : rect.left - origin.left - host.clientLeft + host.scrollLeft,
        width: scroller.clientWidth,
        height: scroller.clientHeight,
      });
    };
    update();
    scroller.style.overflowY = "hidden";
    const observer = new ResizeObserver(update);
    observer.observe(scroller);
    observer.observe(host);
    window.addEventListener("resize", update);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", update);
      if (header && previousHeader) {
        header.inert = previousHeader.inert;
        header.style.visibility = previousHeader.visibility;
      }
      host.style.position = position;
      scroller.style.overflowY = overflow;
      scroller.scrollTop = scrollTop;
    };
  }, [photoRequested, picture]);
  const photoId = useId();
  const photoButton = useRef<HTMLButtonElement>(null);
  const photoClose = useRef<HTMLButtonElement>(null);
  const expandedPhoto = useRef<HTMLDivElement>(null);
  const avatarsStill = useAvatarsStill();
  const fullPhotoSource = photoOpen
    ? avatarSource(profile?.picture)
    : undefined;
  const fullPhoto = fullPhotoSource?.startsWith("data:")
    ? fullPhotoSource
    : fullPhotoSource
      ? session.media(fullPhotoSource)
      : undefined;
  const [readyPhoto, setReadyPhoto] = useState<string>();
  useEffect(() => {
    if (!fullPhoto) return;
    let active = true;
    const image = new Image();
    image.onload = () => {
      if (!active) return;
      void (image.decode?.() ?? Promise.resolve())
        .then(() => {
          if (active) setReadyPhoto(fullPhoto);
        })
        .catch(() => {
          // Keep the visible thumbnail if the original cannot be decoded.
        });
    };
    image.src = fullPhoto;
    return () => {
      active = false;
      image.onload = null;
    };
  }, [fullPhoto]);
  const photoSrc = fullPhoto && readyPhoto === fullPhoto ? fullPhoto : picture;
  const reducedMotion = useReducedMotion();
  const [keyboardPhoto, setKeyboardPhoto] = useState(false);
  const photoTransition = {
    duration: reducedMotion || keyboardPhoto ? 0 : 0.22,
    ease: "easeOut" as const,
  };
  const closePhoto = () => {
    setPhotoOpen(false);
    requestAnimationFrame(() =>
      photoButton.current?.focus({ preventScroll: true }),
    );
  };
  useEffect(() => {
    if (!photoOpen || !photoHost) return;
    photoClose.current?.focus();
    const outsidePhoto = (event: PointerEvent) => {
      const target = event.target;
      if (
        !(target instanceof Node) ||
        expandedPhoto.current?.contains(target) ||
        photoClose.current?.contains(target)
      )
        return;
      setPhotoOpen(false);
      // Preserve focus on a control clicked outside the panel.
      if (region.current?.contains(target)) {
        requestAnimationFrame(() =>
          photoButton.current?.focus({ preventScroll: true }),
        );
      }
    };
    document.addEventListener("pointerdown", outsidePhoto, true);
    return () =>
      document.removeEventListener("pointerdown", outsidePhoto, true);
  }, [photoOpen, photoHost]);

  return (
    <section
      ref={region}
      data-buzz-ui=""
      aria-label="Profile details"
      tabIndex={-1}
      className={styles.root}
      data-profile-npub={npub}
      data-full-bleed=""
      onKeyDownCapture={(event) => {
        if (photoOpen && event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          closePhoto();
        }
      }}
    >
      <div
        className={styles.profileContents}
        data-photo-open={photoOpen || undefined}
        data-photo-instant={keyboardPhoto || undefined}
        inert={photoOpen}
      >
        <div
          data-profile-hero=""
          className={`${hero.hero} ${hero.panelHero} ${styles.hero}`}
        >
          <ProfileBackdrop src={picture} panelArtwork />
          <ProfileStatusBubble session={session} pubkey={pubkey} />
          <PhotoButton
            layoutId={photoId}
            transition={photoTransition}
            ref={photoButton}
            type="button"
            className={styles.portrait}
            disabled={!picture}
            aria-label="Enlarge profile photo"
            aria-description={
              presence === "unknown" ? name : `${name}, ${presence}`
            }
            onClick={(event) => {
              setKeyboardPhoto(event.detail === 0);
              setPhotoOpen(true);
            }}
          >
            <AgentAvatar
              session={session}
              agentPubkey={pubkey}
              channelId={context?.channelId}
              src={picture}
              alt={`${name} avatar`}
              fallback={name}
              size="fill"
              shape={displayAgent ? "squircle" : "circle"}
              statusBadge={presence === "unknown" ? undefined : presence}
              {...(presenceLabel ? { statusTooltip: presenceLabel } : {})}
            />
          </PhotoButton>
          <div className={styles.identity}>
            <h2 className="text-heading">
              {displayAgent && <RobotIcon className={styles.agentIcon} />}
              {name}
            </h2>
            {displayAgent && profile?.verified && (
              <p
                className={`${styles.verifiedName} text-body-sm text-secondary`}
              >
                <span>{otherName}</span>
                {profile.verified.status === "checked" && (
                  <CheckCircleIcon
                    aria-hidden="true"
                    className={styles.verificationIcon}
                  />
                )}
              </p>
            )}
            {displayAgent && profile?.verified && (
              <p className="text-body-sm text-secondary">
                {profile.verified.status === "checked"
                  ? `Name verified by ${profile.verified.issuerLabel}`
                  : `Cached verification from ${profile.verified.issuerLabel}`}{" "}
                {otherName !== `@${profile.verified.username}` &&
                  `· @${profile.verified.username}`}
              </p>
            )}
            <ProfileArchiveNotice
              session={session}
              pubkey={pubkey}
              canOpen={context && ((link) => context.canOpen(link))}
              open={context && (context.push ?? context.open)}
            />
            {displayAgent && presenceLabel && (
              <span className="text-body-sm text-secondary">
                {presenceLabel}
              </span>
            )}
            <ProfileHeaderTime session={session} pubkey={pubkey} />
          </div>
          {(canSetStatus || canMessage || canEdit) && (
            <div className={hero.actions}>
              {canEdit && (
                <Button
                  size="sm"
                  variant={picture ? "glass" : "subtle"}
                  onClick={editProfile}
                >
                  Edit profile
                </Button>
              )}
              {canSetStatus && (
                <Button
                  ref={statusButton}
                  size="sm"
                  variant={picture ? "glass" : "subtle"}
                  aria-haspopup="dialog"
                  onClick={() => statusEditor.open()}
                >
                  {userStatus ? "Update status" : "Set a status"}
                </Button>
              )}
              {canMessage && (
                <Button
                  size="sm"
                  variant={picture ? "glass" : "subtle"}
                  loading={openingMessage}
                  onClick={() => void openMessage()}
                >
                  Message
                </Button>
              )}
            </div>
          )}
          {messageError && (
            <p role="alert" className="text-body-sm text-danger">
              {messageError}
            </p>
          )}
        </div>
        <Tabs
          value={selectedTab}
          onValueChange={setTab}
          items={[
            { value: "info", label: "Info" },
            ...sections.map(({ value, label }) => ({ value, label })),
            { value: "channels", label: "Channels" },
          ]}
          label="Profile sections"
          variant="panel"
          renderPanel={(selected) => (
            <div
              ref={
                selected === "agent:settings" ? versionHistoryPanel : undefined
              }
              className={styles.tabContent}
            >
              {selected.startsWith("agent:") ? (
                sections.find((item) => item.value === selected)?.render()
              ) : selected === "info" ? (
                (displayAgent ? plainInfo : renderPersonInfo)(
                  <>
                    {!displayAgent && (
                      <ProfileInfoBento
                        username={profile?.verified?.username}
                        about={profile?.about}
                        timeZone={profile?.tz}
                      />
                    )}
                    {displayAgent && <ProfileTimeRows timeZone={profile?.tz} />}
                    {compactIdentity && (
                      <Button
                        size="sm"
                        variant="subtle"
                        aria-expanded={identityOpen}
                        onClick={() => setIdentityOpen((open) => !open)}
                      >
                        {profile?.verified?.status === "cached"
                          ? "Cached verification"
                          : "Identity details"}
                      </Button>
                    )}
                    {showIdentity && !displayAgent && presenceLabel && (
                      <p className="text-body-sm text-secondary">
                        {presenceLabel}
                      </p>
                    )}
                    {showIdentity && profile?.verified && (
                      <SettingsGroup>
                        {!displayAgent && otherName && (
                          <PreferenceRow title={otherName} />
                        )}
                        <PreferenceRow
                          title={`Name verified by ${profile.verified.issuerLabel}`}
                          subtitle={
                            <>
                              Last verified{" "}
                              <time dateTime={verificationIso}>
                                {verificationIso
                                  ? verificationDate?.toLocaleString()
                                  : `Unix time ${profile.verified.verifiedAt}`}
                              </time>
                              .{" "}
                              {profile.verified.status === "cached"
                                ? "Cached evidence; reconnect to check for updates. "
                                : ""}
                              This verifies the name and public key at that
                              time, and does not confirm current account access
                              or current issuer endorsement.
                            </>
                          }
                        />
                      </SettingsGroup>
                    )}
                    {displayAgent && profile?.about && (
                      <SettingsGroup layout="form">
                        <p className={styles.about}>{profile.about}</p>
                      </SettingsGroup>
                    )}
                    {plugin && agents && plugin.agent.place !== "elsewhere" && (
                      <div>
                        <AgentDelete
                          agents={agents}
                          agent={plugin.agent}
                          onRemoved={close}
                        />
                      </div>
                    )}
                    {showIdentity && (
                      <ProfileCopyField
                        label="Public key"
                        value={npub}
                        copyLabel="Copy npub"
                      >
                        <code className={styles.keyValue} title={npub}>
                          {abbreviatedPublicKey(pubkey) ?? npub}
                        </code>
                      </ProfileCopyField>
                    )}
                    {knownAgent && verifiedOwner && (
                      <ProfileAgentIdentity
                        key={verifiedOwner}
                        session={session}
                        owner={verifiedOwner}
                        viewer={viewer}
                        context={context}
                      />
                    )}
                    <ProfilePublicMetadata nip05={profile?.nip05} />
                    {status === "loading"
                      ? (!profile || (profile.verified && retrying)) && (
                          <p role="status">Loading profile…</p>
                        )
                      : readFailed && (
                          <p role="alert">Could not load this profile.</p>
                        )}
                    {ownerUnconfirmed && (
                      <p role="alert">
                        Could not confirm who manages this agent.
                      </p>
                    )}
                    {offerRetry && (
                      <Button
                        ref={retryButton}
                        size="compact"
                        loading={retrying || ownerRechecking}
                        onFocus={() => setRetryFocused(true)}
                        onBlur={() => setRetryFocused(false)}
                        onClick={() => {
                          setRetrying(true);
                          retry((value) => value + 1);
                        }}
                      >
                        Retry profile
                      </Button>
                    )}
                  </>,
                )
              ) : (
                <ProfileChannels
                  session={session}
                  pubkey={pubkey}
                  navigation={navigation}
                  communityOrigin={communityOrigin}
                  viewer={viewer}
                />
              )}
            </div>
          )}
        />
      </div>
      {photoHost &&
        createPortal(
          <AnimatePresence>
            {photoOpen && photoSrc && (
              <motion.div
                className={styles.photoViewer}
                style={photoBounds ?? {}}
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={photoTransition}
                data-buzz-ui=""
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    closePhoto();
                  }
                }}
                aria-label="Expanded profile photo"
              >
                <motion.div
                  ref={expandedPhoto}
                  layoutId={photoId}
                  transition={photoTransition}
                  className={styles.expandedPhoto}
                  initial={{
                    filter:
                      reducedMotion || keyboardPhoto
                        ? "blur(0px)"
                        : "blur(8px)",
                  }}
                  animate={{ filter: "blur(0px)" }}
                  exit={{
                    filter:
                      reducedMotion || keyboardPhoto
                        ? "blur(0px)"
                        : "blur(8px)",
                  }}
                  role="img"
                  aria-label={name}
                >
                  {avatarsStill ? (
                    <StillFrame key={photoSrc} src={photoSrc} />
                  ) : (
                    <img src={photoSrc} alt="" />
                  )}
                </motion.div>
                <div className={styles.photoClose}>
                  <Button
                    ref={photoClose}
                    size="sm"
                    variant="subtle"
                    onClick={closePhoto}
                  >
                    <XIcon size={16} aria-hidden="true" /> Close photo
                  </Button>
                </div>
              </motion.div>
            )}
          </AnimatePresence>,
          photoHost,
        )}
      {statusEditor.editor && scope && (
        <StatusEditor
          session={session}
          scope={scope}
          current={statusEditor.editor.current}
          viewer={statusEditor.editor.viewer}
          close={statusEditor.close}
          finalFocus={statusButton}
        />
      )}
    </section>
  );
}
