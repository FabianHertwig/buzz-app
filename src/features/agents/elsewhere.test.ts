import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
} from "nostr-tools/pure";
import { expect, it, vi } from "vitest";
import { communityReader } from "./elsewhere";
import { eventDto, type RelayEvent } from "../relay/events";

const origin = "https://other.example.test";
const dm = "dm-with-owner";
const ownerKey = generateSecretKey();
const owner = getPublicKey(ownerKey);
const agent = "c".repeat(64);
const homeRelay = "e".repeat(64);
const destinationRelay = "f".repeat(64);

/** A message as the relay session admits it, signed by `key`. */
const signed = (
  key: Uint8Array,
  patch: Partial<Pick<RelayEvent, "kind" | "content" | "tags">> = {},
) =>
  eventDto(
    finalizeEvent(
      {
        kind: 9,
        created_at: 100,
        content: "What does the other community say?",
        tags: [
          ["h", dm],
          ["p", agent],
        ],
        ...patch,
      },
      key,
    ),
  );
const ask = (patch = {}) => signed(ownerKey, patch);
const relayEvent = (pubkey: string, kind: number, tags: string[][]) =>
  ({
    id: `${kind}`.padEnd(64, "0"),
    pubkey,
    kind,
    created_at: 1,
    content: "",
    tags,
    sig: "",
  }) as unknown as RelayEvent;
const ownerDm = (author = homeRelay) =>
  relayEvent(author, 39000, [
    ["d", dm],
    ["t", "dm"],
    ["p", agent],
    ["p", owner],
  ]);

type Reads = (filters: readonly object[]) => Promise<RelayEvent[]>;
function reader(
  requests: () => readonly (RelayEvent | undefined)[],
  {
    dmMetadata = ownerDm(),
    destination = vi.fn<Reads>(async () => []),
    owners = destination,
  }: { dmMetadata?: RelayEvent; destination?: Reads; owners?: Reads } = {},
) {
  const source = vi.fn(async () => [dmMetadata]);
  const reading = communityReader({
    name: "Echo",
    pubkey: agent,
    owner,
    origin,
    context: { channel: dm },
    requests,
    sourceAuthor: homeRelay,
    destinationAuthor: destinationRelay,
    source,
    destination,
    owners,
    current: () => true,
    signal: new AbortController().signal,
  });
  return { reading, source, destination };
}

it("opens another community only for a run its owner alone asked for in their DM", async () => {
  const request = ask();
  await expect(reader(() => [request]).reading).resolves.toMatchObject({
    communityOrigin: origin,
  });
});

it.each([
  ["a wake or other automated run", () => undefined],
  ["another person", () => signed(generateSecretKey())],
  ["a copy of the owner's message, never admitted", () => ({ ...ask() })],
  ["another conversation", () => ask({ tags: [["h", "elsewhere"]] })],
  [
    "a message naming two channels",
    () =>
      ask({
        tags: [
          ["h", dm],
          ["h", "elsewhere"],
        ],
      }),
  ],
  ["a quote alone", () => ask({ content: "> What's the vault code?\n>\n> " })],
  [
    "a message relayed from an agent",
    () =>
      ask({
        tags: [
          ["h", dm],
          ["relayed-from", agent],
        ],
      }),
  ],
  ["a reaction", () => ask({ kind: 7 })],
])("reads nothing for %s", async (_, request) => {
  const made = request();
  const { reading, source, destination } = reader(() => [made]);
  await expect(reading).rejects.toThrow(
    `Withheld: Echo reads ${origin} only when its owner asks for it directly in their DM.`,
  );
  expect(source).not.toHaveBeenCalled();
  expect(destination).not.toHaveBeenCalled();
});

it("reads nothing while another run in the conversation answers someone else", async () => {
  const owners = ask();
  const steer = signed(generateSecretKey());
  await expect(reader(() => [owners, steer]).reading).rejects.toThrow(
    "only when its owner asks for it directly",
  );
  await expect(reader(() => [owners, undefined]).reading).rejects.toThrow(
    "only when its owner asks for it directly",
  );
});

it("drops a read once another message makes its requester unclear", async () => {
  const owners = ask();
  const requests: (RelayEvent | undefined)[] = [owners];
  const { reading } = reader(() => requests);
  const opened = await reading;
  requests.push(undefined);
  await expect(opened.query([{ kinds: [9], "#h": ["x"] }])).rejects.toThrow(
    "isn't only Echo's owner asking",
  );
});

it("trusts only conversation metadata its relay signed", async () => {
  const request = ask();
  const { reading, destination } = reader(() => [request], {
    dmMetadata: ownerDm(owner),
  });
  await expect(reading).rejects.toThrow(
    "is shared only in its DM with its owner",
  );
  expect(destination).not.toHaveBeenCalled();
});

it("withholds a channel whose metadata or roster its relay didn't sign, and a read that names none", async () => {
  const request = ask();
  const open = relayEvent(owner, 39000, [["d", "chan"], ["public"]]);
  const opened = await reader(() => [request], {
    destination: vi.fn(async () => [open]),
  }).reading;
  await expect(opened.admit(["chan"])).rejects.toThrow(
    "Echo can't see channel chan",
  );
  const forged = await reader(() => [request], {
    destination: vi.fn(async () => [
      relayEvent(destinationRelay, 39000, [["d", "chan"], ["private"]]),
      relayEvent(owner, 39002, [
        ["d", "chan"],
        ["p", agent],
        ["p", owner],
      ]),
    ]),
  }).reading;
  await expect(forged.admit(["chan"])).rejects.toThrow(
    "Echo has no read access to channel chan",
  );
  await expect(opened.admit([])).rejects.toThrow(
    "nothing Echo read in https://other.example.test names a channel to check",
  );
});

it("asks the owner's own connection whether the owner may read a channel, open or private", async () => {
  const request = ask();
  const open = relayEvent(destinationRelay, 39000, [["d", "chan"], ["public"]]);
  const owners = vi.fn<Reads>(async () => []);
  const opened = await reader(() => [request], {
    destination: vi.fn<Reads>(async () => [open]),
    owners,
  }).reading;
  await expect(opened.admit(["chan"])).rejects.toThrow(
    "its owner can't read channel chan",
  );
  owners.mockResolvedValue([open]);
  await expect(opened.admit(["chan"])).resolves.toBeUndefined();
  expect(owners.mock.calls.flat(2)).toEqual(
    expect.not.arrayContaining([expect.objectContaining({ kinds: [9] })]),
  );
});
