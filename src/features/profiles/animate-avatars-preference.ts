import type { DeviceSetting } from "../../shared/device-settings";
import { devicePreference } from "../messages/device-preference";

/** Whether animated avatars play when nobody has chosen. */
export const ANIMATE_AVATARS_BY_DEFAULT = true;

/** Device-local choice to play animated avatars, built-in or uploaded. Off keeps every
 * avatar still and downloads no animation; Reduce Motion keeps them still
 * either way. */
export const animateAvatarsPreference = devicePreference(
  "buzz-animate-avatars.v1",
  "buzz-animate-avatars-changed",
  ANIMATE_AVATARS_BY_DEFAULT,
);

/** Playing animated avatars, as a device setting. */
export const animateAvatarsSetting = {
  key: "appearance.animate_avatars",
  description:
    "Agents' animated pictures play once when they open or you point at them. Off keeps every avatar still, and so does Reduce motion.",
  schema: { type: "boolean" },
  applies:
    "Built-in and uploaded animated pictures; Reduce motion keeps them still.",
  read: () => ({
    value: animateAvatarsPreference.read(),
    unsaved: animateAvatarsPreference.unsaved(),
  }),
  write: (value) => {
    animateAvatarsPreference.set(value as boolean);
  },
  subscribe: animateAvatarsPreference.subscribe,
} as const satisfies DeviceSetting;
