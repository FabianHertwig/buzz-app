import { npubEncode } from "nostr-tools/nip19";
import { expect, it, vi } from "vitest";
import type { ComposerSession } from "../../features/messages/composer-session";
import { fetchMentionDirectoryPage } from "./useMentionDirectory";

it("keeps a person when a refined query matches only their verified names or handle", async () => {
  const fake = { pubkey: "a".repeat(64), name: "Fake" };
  const handled = {
    pubkey: "c".repeat(64),
    name: "F. Kay",
    username: "fakeuser",
  };
  const other = { pubkey: "b".repeat(64), name: "Fake" };
  const shared = new Map([
    [
      fake.pubkey,
      {
        name: "fname",
        verified: {
          displayName: "fname",
          fullName: "Fake Name",
          username: "fakename",
        },
      },
    ],
  ]);
  const people = vi.fn(async () => ({
    people: [fake, handled, other],
    hasMore: false,
  }));
  const session = {
    directMessages: { people },
    profiles: { snapshot: () => shared },
  } as unknown as ComposerSession;
  const signal = new AbortController().signal;
  await fetchMentionDirectoryPage(session, "fake", signal);
  // The complete page for "fake" answers longer queries without another read.
  const refine = async (query: string) =>
    (await fetchMentionDirectoryPage(session, query, signal)).people;
  expect(await refine("fake n")).toEqual([fake]);
  expect(await refine("fakena")).toEqual([fake]);
  expect(await refine("fakeu")).toEqual([handled]);
  expect(people).toHaveBeenCalledOnce();
});

it("reads again past a prefix too short for the relay to search verified names", async () => {
  // Profile name "Dana Moss", verified username "dmoss": the relay finds
  // them for "dmo" but not "dm".
  const dana = { pubkey: "a".repeat(64), name: "Dana Moss" };
  const bot = { pubkey: "b".repeat(64), name: "dmoss-bot" };
  const people = vi.fn(async (query: string) => ({
    people: query === "dm" ? [bot] : [bot, dana],
    hasMore: false,
  }));
  const session = {
    directMessages: { people },
    profiles: { snapshot: () => new Map() },
  } as unknown as ComposerSession;
  const signal = new AbortController().signal;
  await fetchMentionDirectoryPage(session, "dm", signal);
  expect(
    (await fetchMentionDirectoryPage(session, "dmoss", signal)).people,
  ).toEqual([bot, dana]);
  expect(people).toHaveBeenCalledTimes(2);
});

const avery = { pubkey: "a".repeat(64), name: "Avery" };
it.each([
  ["npub", npubEncode(avery.pubkey)],
  ["nostr: npub", `nostr:${npubEncode(avery.pubkey)}`],
  ["uppercase hex key", avery.pubkey.toUpperCase()],
])(
  "reads the person a pasted %s names, not a cached name-prefix page",
  async (_case, key) => {
    const people = vi.fn(async (query: string) => ({
      people: [query === key ? avery : { pubkey: "b".repeat(64), name: "B" }],
      hasMore: false,
    }));
    const session = {
      directMessages: { people },
      profiles: { snapshot: () => new Map() },
    } as unknown as ComposerSession;
    const signal = new AbortController().signal;
    await fetchMentionDirectoryPage(session, key.slice(0, 8), signal);
    // A complete page for the start of a key cannot answer its author lookup.
    expect(await fetchMentionDirectoryPage(session, key, signal)).toEqual({
      people: [avery],
      more: false,
    });
    expect(people).toHaveBeenCalledTimes(2);
  },
);
