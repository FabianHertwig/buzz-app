import { expect, it } from "vitest";
import { integrationSettings } from "./gateway";

it("loads settings from a gateway that predates mentions and thread key expressions", () => {
  const config = {
    delivery_mode: "channel_subscriptions",
    group_key_action: "update_message",
    channel_expr: null,
    message_expr: "m",
    message_data_expr: null,
    group_key_expr: "g",
  };
  expect(
    integrationSettings({ revision: 2, config })?.expressions,
  ).toMatchObject({ mentions: "", threadKey: "" });
  expect(
    integrationSettings({
      revision: 2,
      config: { ...config, mentions_expr: "a", thread_key_expr: "b" },
    })?.expressions,
  ).toMatchObject({ mentions: "a", threadKey: "b" });
  expect(
    integrationSettings({
      revision: 2,
      config: { ...config, mentions_expr: 3 },
    }),
  ).toBeUndefined();
});
