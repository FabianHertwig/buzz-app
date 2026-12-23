import {
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
} from "react";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { ThinkingBadge } from "../../shared/design-system/ui/agent-thinking/ThinkingBadge";
import type { RelaySession } from "../relay/session";
import { useChannelActivitySubscription } from "./use-channel-agent-activity";
import "./agent-avatar.css";

type AgentAvatarProps = ComponentProps<typeof Avatar> & {
  session?: RelaySession | undefined;
  agentPubkey?: string | undefined;
  channelId?: string | undefined;
  working?: boolean | undefined;
  thinkingDescriptionId?: string | undefined;
};
export function AgentAvatar(props: AgentAvatarProps) {
  if (props.shape === "squircle") return <ActiveAgentAvatar {...props} />;
  return <Avatar {...props} />;
}
const noSubscribe = () => () => {};
let sharedAvatarResizeObserver: ResizeObserver | undefined;
const avatarResizeListeners = new WeakMap<Element, (width: number) => void>();

function observeAvatarSize(node: Element, onWidth: (width: number) => void) {
  if (typeof ResizeObserver === "undefined") return () => {};
  if (!sharedAvatarResizeObserver) {
    sharedAvatarResizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const listener = avatarResizeListeners.get(entry.target);
        if (!listener) continue;
        const width =
          entry.borderBoxSize?.[0]?.inlineSize ??
          entry.contentRect.width ??
          entry.target.getBoundingClientRect().width;
        if (width > 0) listener(width);
      }
    });
  }
  avatarResizeListeners.set(node, onWidth);
  sharedAvatarResizeObserver.observe(node);
  return () => {
    avatarResizeListeners.delete(node);
    sharedAvatarResizeObserver?.unobserve(node);
  };
}

function ActiveAgentAvatar({
  session,
  agentPubkey,
  channelId,
  working,
  thinkingDescriptionId,
  ...props
}: AgentAvatarProps) {
  const activity = working === undefined ? session?.agentActivity : undefined;
  const subscribe = useChannelActivitySubscription(
    activity,
    channelId || undefined,
  );
  const getThinking = () => {
    const snapshot = activity?.snapshot(channelId || undefined);
    return (
      working ??
      !!(
        agentPubkey &&
        (snapshot?.turns.some(
          (turn) =>
            turn.agent === agentPubkey &&
            turn.state === "working" &&
            (!channelId || turn.channelId === channelId),
        ) ||
          snapshot?.typing.some(
            (entry) =>
              entry.agent === agentPubkey &&
              (!channelId || entry.channelId === channelId),
          ))
      )
    );
  };
  const thinking = useSyncExternalStore(
    channelId ? subscribe : (activity?.subscribe ?? noSubscribe),
    getThinking,
    getThinking,
  );
  const visible = thinking || props.statusBadge === "online";
  const root = useRef<HTMLSpanElement>(null);
  const [size, setSize] = useState(40);
  useLayoutEffect(() => {
    // Only measure and observe rendered width while the thinking/available
    // badge is shown; idle agent avatars skip ResizeObserver and layout reads.
    if (!visible) return;
    const node = root.current;
    if (!node) return;
    const initial = node.getBoundingClientRect().width;
    if (initial > 0)
      setSize((prev) => (Math.abs(prev - initial) < 0.5 ? prev : initial));
    return observeAvatarSize(node, (width) => {
      setSize((prev) => (Math.abs(prev - width) < 0.5 ? prev : width));
    });
  }, [visible]);
  return (
    <>
      <span
        ref={root}
        className="agent-motion-avatar"
        data-size={props.size ?? "default"}
        role="img"
        aria-label={
          props.alt
            ? `${props.alt}${thinking ? ", thinking" : props.statusBadge === "online" ? ", available" : props.statusBadge ? `, ${props.statusBadge}` : ""}`
            : undefined
        }
        aria-hidden={!props.alt || undefined}
      >
        <ThinkingBadge
          avatarSize={size}
          thinking={thinking}
          enabled={visible}
          badgeScale={props.statusBadgeSize === "compact" ? 16 / 22 : 1}
        >
          <Avatar
            {...props}
            alt=""
            size="fill"
            statusBadge={visible ? undefined : props.statusBadge}
          />
        </ThinkingBadge>
      </span>
      {thinkingDescriptionId && (
        <span className="sr-only" id={thinkingDescriptionId}>
          {thinking ? "Agent is thinking" : ""}
        </span>
      )}
    </>
  );
}
