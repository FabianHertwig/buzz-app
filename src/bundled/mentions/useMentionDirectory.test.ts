// @vitest-environment jsdom
import { npubEncode } from "nostr-tools/nip19";
import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { ComposerSession } from "../../features/messages/composer-session";
import type { ChannelSummary } from "../../features/relay/contracts";
import {
  fetchMentionDirectoryPage,
  useMentionDirectory,
} from "./useMentionDirectory";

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

it("reads again rather than refine a page whose verified names are unconfirmed", async () => {
  // Found by verified heads alone, neither has a lookup under this authority.
  const jose = { pubkey: "a".repeat(64), name: "a".repeat(10) };
  const josh = { pubkey: "b".repeat(64), name: "b".repeat(10) };
  const people = vi.fn(async () => ({ people: [jose, josh], hasMore: false }));
  const session = {
    directMessages: { people, verified: vi.fn() },
    profiles: {
      snapshot: () => new Map(),
      verifiedAuthority: () => ({
        pubkey: "f".repeat(64),
        multipleIssuers: false,
      }),
    },
  } as unknown as ComposerSession;
  const signal = new AbortController().signal;
  await fetchMentionDirectoryPage(session, "jos", signal);
  await fetchMentionDirectoryPage(session, "jose", signal);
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

it("refilters a narrowed page when a verified name changes while it is open", async () => {
  const jose = { pubkey: "a".repeat(64), name: "a".repeat(10) };
  const josh = { pubkey: "b".repeat(64), name: "b".repeat(10) };
  const verified = (displayName: string) => ({
    name: "",
    verified: { displayName },
  });
  let shared = new Map([
    [jose.pubkey, verified("Jose")],
    [josh.pubkey, verified("Josh")],
  ]);
  let revision = 1;
  const listeners = new Set<() => void>();
  const people = vi.fn(async () => ({ people: [jose, josh], hasMore: false }));
  const session = {
    directMessages: { people },
    profiles: {
      snapshot: () => shared,
      verifiedRevision: () => revision,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  } as unknown as ComposerSession;
  await fetchMentionDirectoryPage(session, "jos", new AbortController().signal);
  const channel = { id: "parent" } as ChannelSummary;
  const { result } = renderHook(() =>
    useMentionDirectory(session, channel, "jose", true, "open"),
  );
  expect(result.current.people).toEqual([jose]);
  // A shared refresh renames Josh to Jose while the query stays open.
  act(() => {
    shared = new Map([...shared, [josh.pubkey, verified("Jose")]]);
    revision += 1;
    for (const listener of listeners) listener();
  });
  expect(result.current.people).toEqual([jose, josh]);
  expect(people).toHaveBeenCalledTimes(1);
});
