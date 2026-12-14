import { expect, it } from "vitest";
import { commandMessage } from "./onboarding-command";

const channel = { id: "11111111-1111-4111-8111-111111111111", name: "design" };

it("names each command in words and in the tag the provider reads", () => {
  expect(commandMessage({ action: "done", step: "AVATAR" })).toEqual({
    text: "I picked a picture for you.",
    tags: [["onboarding", "done", "AVATAR"]],
  });
  expect(commandMessage({ action: "done", step: "CHANNELS", channel })).toEqual(
    {
      text: "I joined #design.",
      tags: [["onboarding", "done", "CHANNELS", channel.id]],
    },
  );
  expect(commandMessage({ action: "done", step: "INVITE" })).toEqual({
    text: "I'm done inviting.",
    tags: [["onboarding", "done", "INVITE"]],
  });
  expect(commandMessage({ action: "skip", step: "CHANNELS" })).toEqual({
    text: "Skip the channels step.",
    tags: [["onboarding", "skip", "CHANNELS"]],
  });
  expect(commandMessage({ action: "later" })).toEqual({
    text: "Not now, maybe later.",
    tags: [["onboarding", "later"]],
  });
  expect(commandMessage({ action: "stop" }).tags).toEqual([
    ["onboarding", "stop"],
  ]);
});
