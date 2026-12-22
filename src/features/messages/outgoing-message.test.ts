import { expect, it, vi } from "vitest";
import type { RelaySession } from "../relay/session";
import { signedMessageTokenTags } from "./message-tokens";
import { publishOutgoing, type OutgoingMessage } from "./outgoing-message";

const mic = "a".repeat(64);
const held = (teams: readonly unknown[]): OutgoingMessage => ({
  channelId: "channel",
  text: "@Mic hi",
  recipients: [mic],
  references: [],
  attachments: [],
  picks: {},
  teams,
});

it("publishes a held message's teams, and refuses one it can't read rather than drop it", async () => {
  let signed: string[][] = [];
  const send = vi.fn(() => {
    signed = signedMessageTokenTags("");
    return "id";
  });
  const session = { messages: { send } } as unknown as RelaySession;
  await publishOutgoing(session, held([{ name: "Crew", members: [mic] }]));
  expect(signed).toEqual([["buzz:team", "Crew", mic]]);
  for (const team of [
    null,
    "Crew",
    { name: "Crew" },
    { name: "Crew", members: ["mic"] },
  ])
    await expect(publishOutgoing(session, held([team]))).rejects.toThrow(
      "invalid team",
    );
  expect(send).toHaveBeenCalledOnce();
});
