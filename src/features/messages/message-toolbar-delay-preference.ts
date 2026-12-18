import { deviceChoicePreference } from "./device-preference";

export function parseMessageToolbarDelay(
  value: string | null,
): 0 | 350 | 700 | "never" {
  if (value === "never") return value;
  if (value === "350" || value === "on") return 350;
  if (value === "700") return 700;
  return 0;
}

export const messageToolbarDelayPreference = deviceChoicePreference(
  "buzz-message-toolbar-delay.v1",
  "buzz-message-toolbar-delay-changed",
  0,
  parseMessageToolbarDelay,
);
