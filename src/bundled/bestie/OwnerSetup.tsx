import { useRef, useState } from "react";
import type {
  Agent,
  Agents,
  OwnerOnboarding,
} from "../../features/agents/service";
import type { CommunityReader } from "../../features/communities/service";
import { ImageIcon } from "../../shared/design-system/icons";
import { AlertDialog } from "../../shared/design-system/ui/AlertDialog";
import { Button } from "../../shared/design-system/ui/Button";
import { AgentIdentityDialog } from "../agents/AgentIdentityDialog";
import { stepLabel, type OnboardingStepName } from "./onboarding-command";
import { useOnboardingRun, type CommandSender } from "./useOnboardingRun";

const STEPS: readonly OnboardingStepName[] = ["AVATAR", "CHANNELS", "INVITE"];
const stepOf = (next: string | undefined) =>
  STEPS.find((step) => step === next);

/** The owner's optional setup beside their first conversation. It shows only
 * what the provider says is next, so it agrees across devices and restarts,
 * and every press is a signed message the provider applies: the strip waits
 * for the provider's progress to move before it shows anything changed. */
export function OwnerSetup({
  progress,
  refresh,
  commands,
  agent,
  agents,
  communities,
}: {
  progress: OwnerOnboarding | undefined;
  refresh(): Promise<OwnerOnboarding | undefined>;
  commands: CommandSender;
  agent: Agent | undefined;
  agents: Agents;
  communities?: CommunityReader | undefined;
}) {
  const run = useOnboardingRun({ progress, refresh, commands });
  const [choosing, setChoosing] = useState(false);
  const [stopping, setStopping] = useState(false);
  const avatarTrigger = useRef<HTMLButtonElement>(null);
  const stopTrigger = useRef<HTMLButtonElement>(null);
  const step = stepOf(progress?.next);
  if (progress?.status !== "ACTIVE" || !step) return null;
  const busy = run.pending;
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
