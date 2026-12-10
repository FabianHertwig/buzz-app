import { useRef, useState } from "react";
import type { Agent, Agents } from "../../features/agents/service";
import { usePublicChannelSearch } from "../../features/channels/usePublicChannelSearch";
import type { CommunityReader } from "../../features/communities/service";
import type { ComposerSession } from "../../features/messages/composer-session";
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

type Step = "avatar" | "channels" | "invite";

/** Optional setup beside the owner's first conversation. Each step starts only
 * from its own button, and the whole strip can be dismissed: channels are only
 * previewed here, where the ordinary preview offers Join, and the sharing
 * settings, which can mint a link, open only after the owner confirms. */
export function OwnerSetup({
  session,
  agent,
  agents,
  communities,
  onPreview,
  onOpenInvite,
  onDismiss,
}: {
  session: ComposerSession;
  agent: Agent | undefined;
  agents: Agents;
  communities?: CommunityReader | undefined;
  onPreview(channelId: string): void;
  onOpenInvite(): void;
  onDismiss(): void;
}) {
  const [step, setStep] = useState<Step>();
  const [query, setQuery] = useState("");
  const avatarTrigger = useRef<HTMLButtonElement>(null);
  const inviteTrigger = useRef<HTMLButtonElement>(null);
  const found = usePublicChannelSearch(session, query, step === "channels");
  const toggle = (next: Step) =>
    setStep((current) => (current === next ? undefined : next));
  return (
    <section
      aria-label="Set up Buzz"
      className="flex flex-col gap-2 border-t border-subtle px-4 py-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        <p className="m-0 mr-auto text-label">Set up Buzz</p>
        {agent && (
          <Button
            ref={avatarTrigger}
            size="sm"
            onClick={() => setStep("avatar")}
          >
            <ImageIcon size={14} aria-hidden="true" />
            Choose an avatar
          </Button>
        )}
        <Button size="sm" onClick={() => toggle("channels")}>
          <HashIcon size={14} aria-hidden="true" />
          Find channels
        </Button>
        <Button ref={inviteTrigger} size="sm" onClick={() => setStep("invite")}>
          <TicketIcon size={14} aria-hidden="true" />
          Invite teammates
        </Button>
        <Button size="sm" variant="ghost" onClick={onDismiss}>
          Skip setup
        </Button>
      </div>
      {step === "channels" && (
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
            <ScrollRow as="ul" aria-label="Public channels" className="gap-2">
              {found.channels.map((channel) => (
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
                    aria-label={`Preview #${channel.name}`}
                    onClick={() => onPreview(channel.id)}
                  >
                    Preview
                  </Button>
                </li>
              ))}
            </ScrollRow>
          )}
        </div>
      )}
      {step === "avatar" && agent && (
        <AgentIdentityDialog
          agent={agent}
          agents={agents}
          communities={communities}
          finalFocus={avatarTrigger}
          onClose={() => setStep(undefined)}
        />
      )}
      {step === "invite" && (
        <AlertDialog
          title="Open invite settings?"
          description="Opening them can create an invite link for this community."
          finalFocus={inviteTrigger}
          onClose={() => setStep(undefined)}
          actions={
            <>
              <Button onClick={() => setStep(undefined)}>Not now</Button>
              <Button
                variant="primary"
                onClick={() => {
                  setStep(undefined);
                  onOpenInvite();
                }}
              >
                Open invite settings
              </Button>
            </>
          }
        />
      )}
    </section>
  );
}
