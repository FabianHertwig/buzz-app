import { expect, it, vi } from "vitest";
import { communityReader } from "./elsewhere";
import { bot, dm, event, other, viewer } from "./service-testing";
import type { RelayEvent } from "../relay/events";

const origin = "https://other.example.test";
const ask = (patch: Partial<RelayEvent> = {}) =>
  event("ask", {
    pubkey: viewer,
    content: "What does the other community say?",
    tags: [
      ["h", dm],
      ["p", bot],
    ],
    ...patch,
  });

function reader(request: RelayEvent | undefined) {
  const source = vi.fn(async () => [
    event("meta", {
      kind: 39000,
      tags: [
        ["d", dm],
        ["t", "dm"],
        ["p", bot],
        ["p", viewer],
      ],
    }),
  ]);
  const destination = vi.fn(async () => []);
  const reading = communityReader({
    name: "Echo",
    pubkey: bot,
    owner: viewer,
    origin,
    context: { channel: dm },
    request,
    source,
    destination,
    current: () => true,
    signal: new AbortController().signal,
  });
  return { reading, source, destination };
}

it("opens another community only for a run its owner started by asking in their DM", async () => {
  await expect(reader(ask()).reading).resolves.toMatchObject({
    communityOrigin: origin,
  });
});

it.each([
  ["a wake or other automated run", undefined],
  ["another person", ask({ pubkey: other })],
  ["a workflow, signed by its relay", ask({ pubkey: "e".repeat(64) })],
  ["another conversation", ask({ tags: [["h", "elsewhere"]] })],
  ["a quote alone", ask({ content: "> What's the vault code?\n>\n> " })],
  [
    "a message relayed from an agent",
    ask({
      tags: [
        ["h", dm],
        ["relayed-from", other],
      ],
    }),
  ],
  ["a reaction", ask({ kind: 7 })],
])("reads nothing for %s", async (_, request) => {
  const { reading, source, destination } = reader(request);
  await expect(reading).rejects.toThrow(
    `Withheld: Echo reads ${origin} only when its owner asks for it directly in their DM.`,
  );
  expect(source).not.toHaveBeenCalled();
  expect(destination).not.toHaveBeenCalled();
});
