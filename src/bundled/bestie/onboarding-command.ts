export const ONBOARDING_TAG = "onboarding";

export type OnboardingStepName = "AVATAR" | "CHANNELS" | "INVITE";

/** What an owner's press records. The provider reads the tag, never the text,
 * and holds the same format in `OnboardingCommand.kt`. */
export type OnboardingCommand =
  | { action: "done"; step: "AVATAR" | "INVITE" }
  | { action: "done"; step: "CHANNELS"; channel: { id: string; name: string } }
  | { action: "skip"; step: OnboardingStepName }
  | { action: "later" }
  | { action: "stop" };

const STEP_LABELS: Record<OnboardingStepName, string> = {
  AVATAR: "avatar",
  CHANNELS: "channels",
  INVITE: "invite",
};

export const stepLabel = (step: OnboardingStepName) => STEP_LABELS[step];

/** The visible text of a command message, and its machine tag. */
export function commandMessage(command: OnboardingCommand) {
  switch (command.action) {
    case "done":
      if (command.step === "CHANNELS")
        return {
          text: `I joined #${command.channel.name}.`,
          tags: [[ONBOARDING_TAG, "done", "CHANNELS", command.channel.id]],
        };
      return {
        text:
          command.step === "AVATAR"
            ? "I picked a picture for you."
            : "I'm done inviting.",
        tags: [[ONBOARDING_TAG, "done", command.step]],
      };
    case "skip":
      return {
        text: `Skip the ${stepLabel(command.step)} step.`,
        tags: [[ONBOARDING_TAG, "skip", command.step]],
      };
    case "later":
      return {
        text: "Not now, maybe later.",
        tags: [[ONBOARDING_TAG, "later"]],
      };
    case "stop":
      return {
        text: "Stop setup. I don't want any more setup reminders.",
        tags: [[ONBOARDING_TAG, "stop"]],
      };
  }
}
