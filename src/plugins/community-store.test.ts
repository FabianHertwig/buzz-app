import { describe, expect, it, vi } from "vitest";
import {
  approveSubmission,
  declineSubmission,
  STORE,
  type Store,
  type StoreSession,
  storeOf,
  submissions,
  submitPlugin,
} from "./community-store";

const RELAY = "e".repeat(64);
const OWNER = "a".repeat(64);
const MEMBER = "b".repeat(64);
const OTHER = "f".repeat(64);
const COMMIT = "c".repeat(40);
const MERGED = "9".repeat(40);
const ADDRESS = `30617:${OWNER}:${STORE}`;
const signal = new AbortController().signal;

type Event = {
  id: string;
  pubkey: string;
  kind: number;
  created_at: number;
  tags: string[][];
  content: string;
};
type Filter = {
  kinds?: number[];
  authors?: string[];
  limit?: number;
  "#d"?: string[];
  "#a"?: string[];
  "#e"?: string[];
};
let serial = 0;
const event = (
  pubkey: string,
  kind: number,
  tags: string[][],
  content = "",
): Event => ({
  id: (++serial).toString(16).padStart(64, "0"),
  pubkey,
  kind,
  created_at: 1_800_000_000 + serial,
  tags,
  content,
});
const roster = () =>
  event(RELAY, 13534, [
    ["member", OWNER, "owner"],
    ["member", MEMBER, "member"],
    ["member", OTHER, "member"],
  ]);
const announce = (author = OWNER) => event(author, 30617, [["d", STORE]]);
const manifest = (id: string, name = "Example") =>
  JSON.stringify({ id, name, apiVersion: 1, description: "An example." });
const sent = (author: string, id: string, name?: string) =>
  event(
    author,
    1618,
    [
      ["a", ADDRESS],
      ["c", COMMIT],
    ],
    manifest(id, name),
  );
const decision = (author: string, kind: 1631 | 1632, of: Event) =>
  event(author, kind, [["e", of.id, "", "root"]]);

function sessionWith(events: Event[], viewer = MEMBER) {
  const tagged = (item: Event, filter: Filter, name: "d" | "a" | "e") =>
    !filter[`#${name}`] ||
    item.tags.some(
      (tag) => tag[0] === name && filter[`#${name}`]?.includes(tag[1] ?? ""),
    );
  const read = vi.fn(async (filters: readonly Filter[]) =>
    filters.flatMap((filter) =>
      events
        .filter(
          (item) =>
            (!filter.kinds || filter.kinds.includes(item.kind)) &&
            (!filter.authors || filter.authors.includes(item.pubkey)) &&
            tagged(item, filter, "d") &&
            tagged(item, filter, "a") &&
            tagged(item, filter, "e"),
        )
        .sort((a, b) => b.created_at - a.created_at)
        .slice(0, filter.limit ?? events.length),
    ),
  );
  const pluginStore = {
    submit: vi.fn(async () => ({
      commit: COMMIT,
      branch: `submissions/example.one/${COMMIT.slice(0, 12)}`,
      clone: `https://relay.example/git/${OWNER}/${STORE}`,
      manifest: manifest("example.one", "One"),
    })),
    merge: vi.fn(async () => ({ commit: MERGED })),
    writer: {
      sign: vi.fn(async (template: Omit<Event, "id" | "pubkey">) =>
        event(viewer, template.kind, template.tags, template.content),
      ),
      publish: vi.fn(async (signed: Event) => {
        events.push(signed);
      }),
    },
  };
  const session = {
    relayAuthor: RELAY,
    viewer,
    read,
    pluginStore,
  } as unknown as StoreSession;
  return { session, read, pluginStore, events };
}
const storeFor = async (session: StoreSession) =>
  (await storeOf(session)) as Store;

describe("storeOf", () => {
  it("is the owner's repository of the store's name, kept by the community's owners", async () => {
    const mine = announce();
    const { session } = sessionWith([roster(), mine]);
    const store = await storeOf(session);
    expect(store?.announcement.id).toBe(mine.id);
    expect(store?.keepers).toEqual([OWNER]);
  });

  it("prefers the store the relay signs, still kept by the owners", async () => {
    const relays = announce(RELAY);
    const { session } = sessionWith([roster(), announce(), relays]);
    const store = await storeOf(session);
    expect(store?.announcement.id).toBe(relays.id);
    expect(store?.keepers).toEqual([OWNER]);
  });

  it("is not a member's repository of that name", async () => {
    const { session } = sessionWith([roster(), announce(MEMBER)]);
    expect(await storeOf(session)).toBeNull();
  });

  it("is gone once its author deleted it, but not when someone else says so", async () => {
    const events = [roster(), announce(), event(MEMBER, 5, [["a", ADDRESS]])];
    const { session } = sessionWith(events);
    expect(await storeOf(session)).not.toBeNull();
    events.push(event(OWNER, 5, [["a", ADDRESS]]));
    expect(await storeOf(session)).toBeNull();
    const again = announce();
    events.push(again);
    expect((await storeOf(session))?.announcement.id).toBe(again.id);
  });

  it("counts only the relay's own store, with no keeper, when there is no member list", async () => {
    const relays = announce(RELAY);
    const { session } = sessionWith([announce(), relays]);
    const store = await storeOf(session);
    expect(store?.announcement.id).toBe(relays.id);
    expect(store?.keepers).toEqual([]);
  });

  it("is nothing for a session that is offline", async () => {
    const { session } = sessionWith([roster(), announce()]);
    expect(await storeOf({ ...session, relayAuthor: undefined })).toBeNull();
  });
});

describe("submitPlugin", () => {
  const plugin = { id: "example.one", revision: "r1" };

  it("pushes the installed release, then asks the store's keepers with the manifest that would merge", async () => {
    const { session, pluginStore, events } = sessionWith([
      roster(),
      announce(),
    ]);
    await submitPlugin(session, plugin, signal);
    expect(pluginStore.submit).toHaveBeenCalledWith(OWNER, plugin, signal);
    expect(events.at(-1)).toMatchObject({
      kind: 1618,
      pubkey: MEMBER,
      tags: [
        ["a", ADDRESS],
        ["p", OWNER],
        ["subject", "Add One to the store"],
        ["c", COMMIT],
        ["clone", `https://relay.example/git/${OWNER}/${STORE}`],
        ["branch-name", `submissions/example.one/${COMMIT.slice(0, 12)}`],
      ],
      content: manifest("example.one", "One"),
    });
  });

  it("names the relay's store and tells its owners", async () => {
    const { session, pluginStore, events } = sessionWith([
      roster(),
      announce(RELAY),
    ]);
    await submitPlugin(session, plugin, signal);
    expect(pluginStore.submit).toHaveBeenCalledWith(RELAY, plugin, signal);
    expect(events.at(-1)?.tags.slice(0, 3)).toEqual([
      ["a", `30617:${RELAY}:${STORE}`],
      ["p", RELAY],
      ["p", OWNER],
    ]);
  });

  it("says so when the store already has this version, and asks nobody", async () => {
    const { session, pluginStore } = sessionWith([roster(), announce()]);
    pluginStore.submit.mockRejectedValue(
      Object.assign(new Error("refused"), { status: 409 }),
    );
    await expect(submitPlugin(session, plugin, signal)).rejects.toThrow(
      "The store already has this version of the plugin.",
    );
    expect(pluginStore.writer.sign).not.toHaveBeenCalled();
  });

  it("says the store could not be reached for any other failure", async () => {
    const { session, pluginStore } = sessionWith([roster(), announce()]);
    pluginStore.submit.mockRejectedValue(new Error("offline"));
    await expect(submitPlugin(session, plugin, signal)).rejects.toThrow(
      "The community's store could not be reached. Try again.",
    );
  });

  it("refuses where there is no store, or this Buzz can't send to one", async () => {
    const none = sessionWith([roster()]);
    await expect(submitPlugin(none.session, plugin, signal)).rejects.toThrow(
      "This community has no plugin store.",
    );
    expect(none.pluginStore.submit).not.toHaveBeenCalled();
    const { session } = sessionWith([roster(), announce()]);
    await expect(
      submitPlugin({ ...session, pluginStore: undefined }, plugin, signal),
    ).rejects.toThrow("This community has no plugin store.");
  });
});

describe("submissions", () => {
  it("shows a keeper every open one, newest first, as it would merge", async () => {
    const one = sent(MEMBER, "example.one", "One");
    const two = sent(OTHER, "example.two", "Two");
    const { session } = sessionWith([roster(), announce(), one, two], OWNER);
    const open = await submissions(session, await storeFor(session));
    expect(open).toEqual([
      {
        event: two.id,
        author: OTHER,
        plugin: "example.two",
        name: "Two",
        description: "An example.",
        commit: COMMIT,
        manifest: two.content,
        createdAt: two.created_at,
      },
      expect.objectContaining({ event: one.id, author: MEMBER }),
    ]);
  });

  it("asks only for a member's own", async () => {
    const one = sent(MEMBER, "example.one");
    const { session, read } = sessionWith(
      [roster(), announce(), one, sent(OTHER, "example.two")],
      MEMBER,
    );
    const store = await storeFor(session);
    read.mockClear();
    const open = await submissions(session, store);
    expect(open.map((item) => item.event)).toEqual([one.id]);
    expect(read.mock.calls[0]?.[0]).toEqual([
      { kinds: [1618], "#a": [ADDRESS], authors: [MEMBER], limit: 100 },
    ]);
  });

  it("closes one a keeper approved or declined", async () => {
    const approved = sent(MEMBER, "example.one");
    const declined = sent(MEMBER, "example.two");
    const open = sent(OTHER, "example.four");
    const events = [
      roster(),
      announce(),
      approved,
      declined,
      open,
      decision(OWNER, 1631, approved),
      decision(OWNER, 1632, declined),
    ];
    const { session } = sessionWith(events, OWNER);
    const store = await storeFor(session);
    expect(
      (await submissions(session, store)).map((item) => item.event),
    ).toEqual([open.id]);
    expect(
      await submissions(sessionWith(events, MEMBER).session, store),
    ).toEqual([]);
  });

  // Fails until `submissions` also reads decisions by the people who sent them:
  // today it asks only for the keepers' and the viewer's.
  it("hides from a keeper one its sender took back", async () => {
    const withdrawn = sent(OTHER, "example.three");
    const { session } = sessionWith(
      [roster(), announce(), withdrawn, decision(OTHER, 1632, withdrawn)],
      OWNER,
    );
    expect(await submissions(session, await storeFor(session))).toEqual([]);
  });

  it("stays open when its sender calls it merged, or another member declines it", async () => {
    const one = sent(MEMBER, "example.one");
    const { session, events } = sessionWith(
      [
        roster(),
        announce(),
        one,
        decision(MEMBER, 1631, one),
        decision(OTHER, 1632, one),
      ],
      MEMBER,
    );
    const store = await storeFor(session);
    expect(
      (await submissions(session, store)).map((item) => item.event),
    ).toEqual([one.id]);
    // The same holds for the keeper, whatever a member published.
    const keeper = sessionWith(events, OWNER);
    expect(
      (await submissions(keeper.session, store)).map((item) => item.event),
    ).toEqual([one.id]);
  });

  it("keeps the newest of one person's submissions of a plugin, and each person's own", async () => {
    const older = sent(MEMBER, "example.one", "Old");
    const newer = sent(MEMBER, "example.one", "New");
    const theirs = sent(OTHER, "example.one", "Theirs");
    const { session } = sessionWith(
      [roster(), announce(), older, newer, theirs],
      OWNER,
    );
    expect(
      (await submissions(session, await storeFor(session))).map(
        (item) => item.name,
      ),
    ).toEqual(["Theirs", "New"]);
  });

  it("leaves out one for another repository, without a commit or without a manifest", async () => {
    const { session } = sessionWith(
      [
        roster(),
        announce(),
        event(MEMBER, 1618, [["a", ADDRESS]], manifest("example.one")),
        event(
          MEMBER,
          1618,
          [
            ["a", ADDRESS],
            ["c", COMMIT],
          ],
          "not json",
        ),
        event(
          MEMBER,
          1618,
          [
            ["a", `30617:${OWNER}:elsewhere`],
            ["c", COMMIT],
          ],
          manifest("example.two"),
        ),
      ],
      OWNER,
    );
    expect(await submissions(session, await storeFor(session))).toEqual([]);
  });

  it("is empty for nobody in particular", async () => {
    const { session } = sessionWith([roster(), announce(), sent(MEMBER, "x")]);
    const store = await storeFor(session);
    expect(await submissions({ ...session, viewer: undefined }, store)).toEqual(
      [],
    );
  });
});

describe("deciding", () => {
  const waiting = async (viewer = OWNER) => {
    const one = sent(MEMBER, "example.one");
    const fixture = sessionWith([roster(), announce(), one], viewer);
    const store = await storeFor(fixture.session);
    const [item] = await submissions(fixture.session, store);
    if (!item) throw new Error("nothing waiting");
    return { ...fixture, store, item, one };
  };

  it("approves by merging what was shown, then recording the merge", async () => {
    const { session, pluginStore, store, item, one, events } = await waiting();
    await approveSubmission(session, store, item, signal);
    expect(pluginStore.merge).toHaveBeenCalledWith(OWNER, item, signal);
    expect(item).toMatchObject({
      plugin: "example.one",
      commit: COMMIT,
      manifest: one.content,
    });
    expect(events.at(-1)).toMatchObject({
      kind: 1631,
      pubkey: OWNER,
      tags: [
        ["e", one.id, "", "root"],
        ["p", MEMBER],
        ["a", ADDRESS],
        ["merge-commit", MERGED],
      ],
      content: "",
    });
    expect(await submissions(session, store)).toEqual([]);
  });

  it("records nothing when the submission is not what was shown", async () => {
    const { session, pluginStore, store, item } = await waiting();
    pluginStore.merge.mockRejectedValue(
      Object.assign(new Error("refused"), { status: 409 }),
    );
    await expect(
      approveSubmission(session, store, item, signal),
    ).rejects.toThrow(
      "This submission is not what was shown. Nothing was added.",
    );
    expect(pluginStore.writer.sign).not.toHaveBeenCalled();
    expect(await submissions(session, store)).toHaveLength(1);
  });

  it("records nothing when the store can't be reached", async () => {
    const { session, pluginStore, store, item } = await waiting();
    pluginStore.merge.mockRejectedValue(new Error("offline"));
    await expect(
      approveSubmission(session, store, item, signal),
    ).rejects.toThrow("The community's store could not be reached. Try again.");
    expect(pluginStore.writer.publish).not.toHaveBeenCalled();
  });

  it("declines without touching the store", async () => {
    const { session, pluginStore, store, item, one, events } = await waiting();
    await declineSubmission(session, store, item, signal);
    expect(pluginStore.merge).not.toHaveBeenCalled();
    expect(events.at(-1)).toMatchObject({
      kind: 1632,
      tags: [
        ["e", one.id, "", "root"],
        ["p", MEMBER],
        ["a", ADDRESS],
      ],
    });
    expect(await submissions(session, store)).toEqual([]);
  });

  it("lets the sender take their own back", async () => {
    const { session, store, item } = await waiting(MEMBER);
    await declineSubmission(session, store, item, signal);
    expect(await submissions(session, store)).toEqual([]);
  });
});
