// An agent card sent in a conversation, in the message's preview rail: the
// Marketplace's card laid out wide in the large slot, or a small card, each
// with an explicit Add agent action.
import { useEffect, useRef, useState } from "react";
import { MAX_PNG_BYTES, readSnapshot } from "../../features/agents/agent-share";
import { useAgents } from "../../features/agents/react";
import type { Agent, Agents } from "../../features/agents/service";
import type {
  AttachmentRendererProps,
  CardSizes,
} from "../../features/conversation/contracts";
import { ModelIcon } from "../../features/agents/ModelPicker";
import { SmallCard } from "../../features/messages/SmallCard";
import { RobotIcon } from "../../shared/design-system/icons";
import type { Navigation } from "../../features/navigation/controller";
import type { Attachment } from "../../features/relay/contracts";
import { useRelayConnection } from "../../features/relay/react";
import type { RelayData } from "../../features/relay/service";
import { Button } from "../../shared/design-system/ui/Button";
import {
  StillFrame,
  useStillFrame,
} from "../../shared/design-system/ui/StillFrame";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import { SharedImportDialog } from "./AgentBrowse";
import {
  AgentCardBackdrop,
  AgentPortrait,
  useAgentPortraitSource,
} from "./AgentCard";
import cardStyles from "./AgentCard.module.css";
import styles from "./AgentCardAttachment.module.css";
import { agentTarget } from "./routes";

const CARD = /\.agent\.png$/i;

/** Share names agent cards `<name>.agent.png`. */
export const isAgentCard = (attachment: Attachment) =>
  attachment.kind === "image" && CARD.test(attachment.name ?? "");

/** Landscape, so the card is wide enough for its text beside the portrait,
 * and large because the card is the agent itself. */
export const agentCardSizes = (): CardSizes => ({
  small: true,
  large: { aspect: 1.6 },
  prefer: "large",
});

type Definition = Awaited<ReturnType<typeof readSnapshot>>;

/** What a card holds no agent in, as opposed to a read that failed. */
class NotACard extends Error {}

/** The card's bytes, refused past the card limit as they arrive: a message
 * shows its card unasked, so its sender can't make it read more. */
async function cardBytes(response: Response) {
  if (Number(response.headers.get("content-length")) > MAX_PNG_BYTES) {
    await response.body?.cancel();
    throw new NotACard();
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("No body");
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return new Blob(chunks, { type: "image/png" });
    size += value.byteLength;
    if (size > MAX_PNG_BYTES) {
      await reader.cancel();
      throw new NotACard();
    }
    chunks.push(value);
  }
}

export function AgentCardAttachment({
  attachment,
  source,
  onRemove,
  size,
  agents,
  relay,
  navigator,
}: AttachmentRendererProps & {
  agents: Agents;
  relay: RelayData;
  /** Opens an agent of yours on the Agents page, or a Settings section;
   * absent, nothing offers to. */
  navigator?: Navigation | undefined;
}) {
  const connection = useRelayConnection(relay);
  const { types } = useAgents(agents);
  // `undefined` while the card is read; `null` when it holds no agent.
  const [shared, setShared] = useState<Definition | null>();
  // A read that failed, such as offline, is tried again when chosen.
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const retried = useRef(false);
  const [adding, setAdding] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const notify = useToastNotification();
  const opener = (agent: Agent) =>
    navigator && (() => void navigator.open(agentTarget(agent.pubkey)));
  // biome-ignore lint/correctness/useExhaustiveDependencies: Choosing a card whose read failed reads it again.
  useEffect(() => {
    const controller = new AbortController();
    setShared(undefined);
    setFailed(false);
    fetch(source, { signal: controller.signal })
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return cardBytes(response);
      })
      .then((bytes) =>
        readSnapshot(bytes).catch(() => {
          throw new NotACard();
        }),
      )
      .then(
        (definition) => {
          setShared(definition);
          // It was chosen while it could not be read.
          if (retried.current) setAdding(true);
          retried.current = false;
        },
        (reason) => {
          if (controller.signal.aborted) return;
          retried.current = false;
          if (reason instanceof NotACard) setShared(null);
          else setFailed(true);
        },
      );
    return () => controller.abort();
  }, [source, attempt]);
  const name = (attachment.name ?? "").replace(CARD, "") || "Agent";
  const community =
    connection.status === "ready" ? connection.origin : undefined;
  const shown = shared ?? { name, model: "" };
  const portrait = useAgentPortraitSource(shown, community);
  const picture = portrait.pack?.preview ?? portrait.src;
  const still = useStillFrame(picture);
  // Not a card after all: show the picture it is.
  if (shared === null)
    return <img className={styles.picture} src={source} alt={name} />;
  const runnable = types.filter((type) => !type.remote);
  const waiting = !shared && !failed;
  const act = () => {
    if (waiting) return;
    if (!failed) return setAdding(true);
    retried.current = true;
    setAttempt((value) => value + 1);
  };
  const small = size === "small";
  const icon = <RobotIcon size={20} aria-hidden="true" />;
  const action = (
    <Button
      ref={trigger}
      variant="prominent"
      size="sm"
      aria-label={`${failed ? "Try again" : "Add agent"}: ${shown.name}`}
      aria-haspopup="dialog"
      disabled={waiting}
      onClick={act}
    >
      {failed
        ? small
          ? "Try again"
          : "Couldn’t load. Try again"
        : "Add agent"}
    </Button>
  );
  return (
    <>
      {small ? (
        <SmallCard
          url={source}
          open={() => {
            act();
            return true;
          }}
          title={shown.name}
          caption={shown.model || undefined}
          image={still ? undefined : picture}
          icon={
            still && picture ? (
              <span className={styles.still}>
                <StillFrame key={picture} src={picture} fallback={icon} />
              </span>
            ) : (
              icon
            )
          }
          status={failed ? "Couldn’t load" : undefined}
          statusTone="danger"
          loading={waiting}
          action={action}
          dismiss={onRemove && (async () => onRemove())}
        />
      ) : (
        <div className={styles.large}>
          <AgentCardBackdrop agent={shown} community={community} />
          <span
            className={`${cardStyles.portrait} ${styles.portrait}`}
            aria-hidden="true"
          >
            <AgentPortrait agent={shown} community={community} />
          </span>
          <span className={styles.text}>
            <span className={`${cardStyles.name} text-label`}>
              {shown.name}
            </span>
            {shown.model && (
              <span className={cardStyles.detail}>
                <ModelIcon model={shown.model} />
                <span className={cardStyles.detailText}>{shown.model}</span>
              </span>
            )}
            {shared?.instructions && (
              <span className={`${styles.description} text-body-sm`}>
                {shared.instructions}
              </span>
            )}
            {action}
          </span>
        </div>
      )}
      {adding && shared && (
        <SharedImportDialog
          shared={shared}
          agents={agents}
          types={runnable}
          onImported={(agent) => {
            setAdding(false);
            const show = opener(agent);
            notify(
              `Added ${agent.name} to your agents.`,
              "success",
              show && { label: "Open", onClick: show },
            );
          }}
          {...(navigator && {
            onOpen: (agent: Agent) => {
              setAdding(false);
              opener(agent)?.();
            },
            openSettings: (section: string) =>
              void navigator.open({ version: 1, kind: "settings", section }),
          })}
          onClose={() => setAdding(false)}
          finalFocus={trigger}
        />
      )}
    </>
  );
}
