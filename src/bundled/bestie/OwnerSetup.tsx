import { useEffect, useMemo, useRef, useState } from "react";
import type {
  Agent,
  Agents,
  OwnerOnboarding,
} from "../../features/agents/service";
import type { CommunityReader } from "../../features/communities/service";
import { usePublicChannelSearch } from "../../features/channels/usePublicChannelSearch";
import type { ChannelSummary } from "../../features/relay/contracts";
import { useChannelRoster } from "../../features/relay/react";
import { viewerMember } from "../../features/relay/membership";
import type { RelaySession } from "../../features/relay/session";
import {
  HashIcon,
  ImageIcon,
  TicketIcon,
} from "../../shared/design-system/icons";
import { AlertDialog } from "../../shared/design-system/ui/AlertDialog";
import { Button } from "../../shared/design-system/ui/Button";
import { ScrollRow } from "../../shared/design-system/ui/ScrollRow";
import { SearchField } from "../../shared/design-system/ui/SearchField";
import { AgentIdentityDialog } from "../agents/AgentIdentityDialog";
import { stepLabel, type OnboardingStepName } from "./onboarding-command";
import {
  forgetPreviews,
  rememberPreview,
  useJoinedPreview,
} from "./setup-previews";
import { useChannelSuggestions } from "./useChannelSuggestions";
import { useOnboardingRun, type CommandSender } from "./useOnboardingRun";

type PreviewTarget = Pick<ChannelSummary, "id" | "name" | "description">;

function ChannelCards({
  label,
  channels,
  action,
  onAct,
}: {
  label: string;
  channels: readonly PreviewTarget[];
  action: "Preview" | "I joined this";
  onAct(channel: PreviewTarget): void;
}) {
  return (
    <ScrollRow as="ul" aria-label={label} className="gap-2">
      {channels.map((channel) => (
        <li
          key={channel.id}
          className="flex w-56 shrink-0 flex-col gap-1 rounded-lg border border-subtle p-3"
        >
          <strong className="text-label">#{channel.name}</strong>
          {channel.description && (
            <p className="m-0 line-clamp-2 text-body-sm text-subtle">
              {channel.description}
            </p>
          )}
          <Button
            size="sm"
            aria-label={`${action === "Preview" ? "Preview" : "I joined"} #${channel.name}`}
            onClick={() => onAct(channel)}
          >
            {action}
          </Button>
        </li>
      ))}
    </ScrollRow>
  );
}

const STEPS: readonly OnboardingStepName[] = ["AVATAR", "CHANNELS", "INVITE"];
const stepOf = (next: string | undefined) =>
  STEPS.find((step) => step === next);

/** The open channels the owner already belongs to, which they can confirm as
 * joined without joining anything: the provider checks the membership itself. */
function useJoinedChannels(session: RelaySession, enabled: boolean) {
  const roster = useChannelRoster(session.channels);
  return useMemo(
    () =>
      enabled
        ? roster.channels.filter(
            (channel) =>
              (channel.channelType === "stream" ||
                channel.channelType === "forum") &&
              !channel.private &&
              !channel.archived &&
              !channel.readOnly &&
              !channel.cached &&
              !channel.pending &&
              viewerMember(channel, session.viewer),
          )
        : [],
    [roster.channels, session.viewer, enabled],
  );
}

/** The owner's optional setup beside their first conversation. It shows only
 * what the provider says is next, so it agrees across devices and restarts,
 * and every press is a signed message the provider applies: the strip waits
 * for the provider's progress to move before it shows anything changed. */
export function OwnerSetup({
  session,
  scope,
  agentKey,
  progress,
  refresh,
  commands,
  agent,
  agents,
  communities,
  onPreview,
  onOpenInvite,
}: {
  session: RelaySession;
  scope: string;
  agentKey: string;
  progress: OwnerOnboarding | undefined;
  refresh(): Promise<OwnerOnboarding | undefined>;
  commands: CommandSender;
  agent: Agent | undefined;
  agents: Agents;
  communities?: CommunityReader | undefined;
  /** Opens the channel's read-only preview, whose own Join is the only way in. */
  onPreview(channelId: string): void;
  /** Opens the sharing settings, where an invite link can be created. */
  onOpenInvite(): void;
}) {
  const run = useOnboardingRun({ progress, refresh, commands });
  const [choosing, setChoosing] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [inviting, setInviting] = useState(false);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const avatarTrigger = useRef<HTMLButtonElement>(null);
  const stopTrigger = useRef<HTMLButtonElement>(null);
  const inviteTrigger = useRef<HTMLButtonElement>(null);
  const step = stepOf(progress?.next);
  const finding = progress?.status === "ACTIVE" && step === "CHANNELS";
  const suggested = useChannelSuggestions(session, progress?.goal, finding);
  const found = usePublicChannelSearch(session, query, finding && searching);
  const joined = useJoinedPreview(session, scope, agentKey);
  const already = useJoinedChannels(session, finding);
  const idle = !run.pending && !run.error;
  useEffect(() => {
    if (!joined || !finding || !idle) return;
    forgetPreviews(scope, agentKey);
    run.start({ action: "done", step: "CHANNELS", channel: joined });
  }, [joined, finding, idle, scope, agentKey, run.start]);
  if (progress?.status !== "ACTIVE" || !step) return null;
  const busy = run.pending;
  const preview = (channel: PreviewTarget) => {
    rememberPreview(scope, agentKey, channel);
    onPreview(channel.id);
  };
  return (
    <section
      aria-label="Set up Buzz"
      aria-busy={busy}
      className="flex flex-col gap-2 border-t border-subtle px-4 py-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        <p className="m-0 mr-auto text-label">Set up Buzz</p>
        {step === "AVATAR" && agent && (
          <Button
            ref={avatarTrigger}
            size="sm"
            disabled={busy}
            onClick={() => setChoosing(true)}
          >
            <ImageIcon size={14} aria-hidden="true" />
            Choose an avatar
          </Button>
        )}
        {step === "INVITE" && (
          <Button
            ref={inviteTrigger}
            size="sm"
            disabled={busy}
            onClick={() => setInviting(true)}
          >
            <TicketIcon size={14} aria-hidden="true" />
            Invite teammates
          </Button>
        )}
        {step === "INVITE" && (
          <Button
            size="sm"
            disabled={busy}
            onClick={() => run.start({ action: "done", step: "INVITE" })}
          >
            I’m done inviting
          </Button>
        )}
        {step === "CHANNELS" && (
          <Button
            size="sm"
            disabled={busy}
            onClick={() => setSearching((open) => !open)}
          >
            <HashIcon size={14} aria-hidden="true" />
            Search channels
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => run.start({ action: "skip", step })}
        >
          Skip the {stepLabel(step)} step
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => run.start({ action: "later" })}
        >
          Later
        </Button>
        <Button
          ref={stopTrigger}
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => setStopping(true)}
        >
          Stop setup
        </Button>
      </div>
      {step === "CHANNELS" && suggested.length > 0 && (
        <ChannelCards
          label="Channels that fit your goal"
          channels={suggested}
          action="Preview"
          onAct={preview}
        />
      )}
      {step === "CHANNELS" && already.length > 0 && (
        <ChannelCards
          label="Channels you are already in"
          channels={already}
          action="I joined this"
          onAct={(channel) =>
            run.start({
              action: "done",
              step: "CHANNELS",
              channel: { id: channel.id, name: channel.name },
            })
          }
        />
      )}
      {step === "CHANNELS" && searching && (
        <div className="flex flex-col gap-2">
          <SearchField
            label="Search public channels"
            placeholder="Search public channels"
            variant="compact"
            value={query}
            onValueChange={setQuery}
          />
          {found.error && (
            <p role="alert" className="m-0 text-body-sm text-danger">
              {found.error}
            </p>
          )}
          {found.channels.length > 0 && (
            <ChannelCards
              label="Public channels"
              channels={found.channels}
              action="Preview"
              onAct={preview}
            />
          )}
        </div>
      )}
      {busy && (
        <p role="status" className="m-0 text-body-sm text-subtle">
          Saving…
        </p>
      )}
      {run.error && (
        <p
          role="alert"
          className="m-0 flex items-center gap-2 text-body-sm text-danger"
        >
          {run.error}
          <Button size="sm" onClick={run.retry}>
            Retry
          </Button>
          <Button size="sm" variant="ghost" onClick={run.dismiss}>
            Dismiss
          </Button>
        </p>
      )}
      {choosing && agent && (
        <AgentIdentityDialog
          agent={agent}
          agents={agents}
          communities={communities}
          finalFocus={avatarTrigger}
          onSaved={() => run.start({ action: "done", step: "AVATAR" })}
          onClose={() => setChoosing(false)}
        />
      )}
      {inviting && (
        <AlertDialog
          title="Open invite settings?"
          description="Open invite settings to create an invite link."
          finalFocus={inviteTrigger}
          onClose={() => setInviting(false)}
          actions={
            <>
              <Button onClick={() => setInviting(false)}>Not now</Button>
              <Button
                variant="primary"
                onClick={() => {
                  setInviting(false);
                  onOpenInvite();
                }}
              >
                Open invite settings
              </Button>
            </>
          }
        />
      )}
      {stopping && (
        <AlertDialog
          title="Stop setup?"
          description="This ends setup for good, and you won’t get any more setup reminders."
          finalFocus={stopTrigger}
          onClose={() => setStopping(false)}
          actions={
            <>
              <Button onClick={() => setStopping(false)}>
                Keep setting up
              </Button>
              <Button
                variant="primary"
                onClick={() => {
                  setStopping(false);
                  run.start({ action: "stop" });
                }}
              >
                Stop setup
              </Button>
            </>
          }
        />
      )}
    </section>
  );
}
