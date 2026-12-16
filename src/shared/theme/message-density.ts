import { useSyncExternalStore } from "react";
import {
  DEFAULT_MESSAGE_AVATAR_SIZE,
  parseMessageAvatarSize,
  parseMessageDensity,
  type MessageAvatarSize,
  type MessageDensity,
} from "./service";

/** The appearance service and its pre-paint script own these root attributes. */
const DENSITY = "data-message-density";
const AVATAR_SIZE = "data-message-avatar-size";
const listeners = new Set<() => void>();
let observer: MutationObserver | undefined;

function subscribe(listener: () => void) {
  listeners.add(listener);
  // One observer serves every conversation row.
  if (!observer) {
    observer = new MutationObserver(() => {
      for (const notify of listeners) notify();
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: [DENSITY, AVATAR_SIZE],
    });
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      observer?.disconnect();
      observer = undefined;
    }
  };
}

const appliedDensity = (): MessageDensity =>
  parseMessageDensity(document.documentElement.getAttribute(DENSITY));

const appliedAvatarSize = (): MessageAvatarSize =>
  parseMessageAvatarSize(document.documentElement.getAttribute(AVATAR_SIZE));

/** The applied density, for layout choices CSS cannot make (row order, alignment). */
export function useMessageDensity(): MessageDensity {
  return useSyncExternalStore(subscribe, appliedDensity, () => "default");
}

/** The shared Avatar size that draws each profile picture size beside a message. */
export const MESSAGE_AVATAR = {
  small: "default",
  medium: "large",
  large: "xlarge",
} as const satisfies Record<MessageAvatarSize, string>;

/** The applied profile picture size, for components that take a size prop. */
export function useMessageAvatarSize(): MessageAvatarSize {
  return useSyncExternalStore(
    subscribe,
    appliedAvatarSize,
    () => DEFAULT_MESSAGE_AVATAR_SIZE,
  );
}
