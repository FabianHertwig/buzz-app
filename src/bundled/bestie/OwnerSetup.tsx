import { useRef, useState } from "react";
import type { Agent, Agents } from "../../features/agents/service";
import type { CommunityReader } from "../../features/communities/service";
import { ImageIcon } from "../../shared/design-system/icons";
import { Button } from "../../shared/design-system/ui/Button";
import { AgentIdentityDialog } from "../agents/AgentIdentityDialog";

/** Optional setup beside the owner's first conversation. Each step starts only
 * from its own button, and the whole strip can be dismissed. */
export function OwnerSetup({
  agent,
  agents,
  communities,
  onDismiss,
}: {
  agent: Agent | undefined;
  agents: Agents;
  communities?: CommunityReader | undefined;
  onDismiss(): void;
}) {
  const [choosing, setChoosing] = useState(false);
  const avatarTrigger = useRef<HTMLButtonElement>(null);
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
            onClick={() => setChoosing(true)}
          >
            <ImageIcon size={14} aria-hidden="true" />
            Choose an avatar
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={onDismiss}>
          Skip setup
        </Button>
      </div>
      {choosing && agent && (
        <AgentIdentityDialog
          agent={agent}
          agents={agents}
          communities={communities}
          finalFocus={avatarTrigger}
          onClose={() => setChoosing(false)}
        />
      )}
    </section>
  );
}
