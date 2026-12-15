import { useEffect, useSyncExternalStore } from "react";
import { useAgentPortraitSource } from "../agents/AgentCard";
import messageStyles from "../../features/messages/Messages.module.css";
import { RobotIcon } from "../../shared/design-system/icons";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import {
  MESSAGE_AVATAR,
  useMessageAvatarSize,
} from "../../shared/theme/message-density";
import {
  clearView,
  replaceView,
  subscribeView,
  viewRevision,
  writeView,
} from "../../shared/view-state";
import styles from "./PinnedBestie.module.css";

const key = (agent: string) => `bestie-first-agent.v1:${agent}`;
// Builds before provider welcomes kept only the receipt above, for a first
// agent of any harness, so only this marks one its provider may greet.
const greetingKey = (agent: string) => `bestie-provider-welcome.v1:${agent}`;

/** Capture creation provenance before the saved choice can unmount its chooser.
 * Optional local decoration: storage failure must not block agent creation.
 * Whether both records were saved is returned. */
export function rememberFirstAgent(scope: string, agent: string) {
  const receipt = writeView(scope, key(agent), { channel: null });
  const greeting = writeView(scope, greetingKey(agent), true);
  return receipt && greeting;
}

/** Drops `agent`'s first-agent provenance once another agent is the owner's
 * first agent, so it stays an ordinary agent that nothing greets. */
export function forgetFirstAgent(scope: string, agent: string) {
  clearView(scope, key(agent), greetingKey(agent));
}

/** Whether this build's first-agent setup made `agent`, so its provider, when
 * it has one, greets it instead of the local welcome. */
export function useProviderGreets(scope: string, agent: string) {
  return useSyncExternalStore(
    (listener) => subscribeView(scope, listener, greetingKey(agent)),
    () => viewRevision(scope, greetingKey(agent)) === "true",
  );
}

export function useFirstAgentWelcome(
  scope: string,
  agent: string,
  channel: string,
) {
  const revision = useSyncExternalStore(
    (listener) => subscribeView(scope, listener, key(agent)),
    () => viewRevision(scope, key(agent)),
  );
  let savedChannel: string | null | undefined;
  try {
    const receipt: unknown = JSON.parse(revision ?? "null");
    if (receipt && typeof receipt === "object" && "channel" in receipt) {
      if (receipt.channel === null || typeof receipt.channel === "string")
        savedChannel = receipt.channel;
    }
  } catch {
    // A malformed or unavailable receipt supplies no first-creation evidence.
  }
  useEffect(() => {
    if (savedChannel === null)
      replaceView(scope, key(agent), revision, { channel });
  }, [scope, agent, channel, revision, savedChannel]);
  return savedChannel === channel;
}

/** Local app content using incoming-message presentation, never a relay row. */
export function FirstAgentWelcome({
  name,
  picture,
  community,
}: {
  name: string;
  picture?: string | undefined;
  community?: string | undefined;
}) {
  const { src } = useAgentPortraitSource({ name, picture }, community);
  const avatarSize = useMessageAvatarSize();
  return (
    <article
      className={`${messageStyles.message} ${styles.welcome}`}
      data-layout="timeline"
      aria-label="Welcome to Buzz"
    >
      <span className={messageStyles.messageGutter} />
      <div className={messageStyles.messageBody}>
        <div className={messageStyles.messageContent}>
          <div className={messageStyles.messageAvatar}>
            <Avatar
              src={src}
              alt={`${name} avatar`}
              fallback={name}
              shape="squircle"
              size={MESSAGE_AVATAR[avatarSize]}
            />
          </div>
          <div className={messageStyles.byline}>
            <strong className={messageStyles.author}>
              <RobotIcon
                aria-hidden="true"
                className={messageStyles.authorAgentIcon}
              />
              {name}
            </strong>
          </div>
          <div className={messageStyles.messageBubble}>
            <div className={messageStyles.text}>
              <h3>Welcome to Buzz!</h3>
              <p>
                Since I’m your first agent, you can find me at the top of the
                left sidebar. As you create more agents, you can choose which
                one shows up there.
              </p>
              <p>
                In addition to any instructions you’ve given me during setup, I
                can also answer questions about working in Buzz.
              </p>
              <p>Ask away, or tell me what you’d like to work on.</p>
            </div>
          </div>
        </div>
      </div>
    </article>
  );
}
