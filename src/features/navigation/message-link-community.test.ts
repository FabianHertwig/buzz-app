import { afterEach, expect, it, vi } from "vitest";
import {
  createLinkNotices,
  createMessageLinkRouting,
  lookUpLink,
  type LinkCommunities,
} from "./message-link-community";
import {
  linkWorld as world,
  type LinkCommunityFixture as Community,
} from "./link-communities-testing";
import { buzzLinkTarget } from "./buzz-links";
import { createNavigationController } from "./controller";
import { createMemoryHistory } from "./history";

afterEach(() => vi.useRealTimers());

const viewer = "a".repeat(64);
const here = "https://here.example";
const there = "https://there.example";
const third = "https://third.example";
const id = "c".repeat(64);
const link = { channelId: "general", messageId: id };
const href = `buzz://message?channel=general&id=${id}`;

const scope = { viewer, communityOrigin: here };
const look = (
  communities: LinkCommunities,
  timing = { waitMs: 1_000, readMs: 500 },
) => lookUpLink(communities, scope, link, new AbortController().signal, timing);

it("answers from this community alone when it holds the message", async () => {
  const t = world({
    [here]: { channels: ["general"], answer: "found" },
    [there]: { channels: ["general"], answer: "found" },
  });
  await expect(look(t.communities)).resolves.toMatchObject({
    here: "found",
    found: [],
  });
  expect(t.reads).toEqual([here]);
});

it("after a local miss, reads only communities that list the channel", async () => {
  const t = world({
    [here]: { channels: ["general"], answer: "absent" },
    [there]: { channels: ["general"], answer: "found" },
    [third]: { channels: ["random"], answer: "found" },
  });
  await expect(look(t.communities)).resolves.toEqual({
    here: "absent",
    found: [there],
    unchecked: [],
    unheld: [],
    signIn: [],
  });
  expect(t.reads).toEqual([here, there]);
});

it("waits for a channel list that arrives late at startup", async () => {
  const setup: Record<string, Community> = {
    [here]: { channels: [] },
    [there]: { list: "loading", channels: [], answer: "found" },
  };
  const t = world(setup);
  const lookup = look(t.communities);
  await Promise.resolve();
  expect(t.reads).toEqual([]);
  setup[there] = { list: "ready", channels: ["general"], answer: "found" };
  t.listed(there);
  await expect(lookup).resolves.toMatchObject({
    here: "absent",
    found: [there],
    unchecked: [],
  });
});

it("reports a timed-out community as unchecked beside a match", async () => {
  vi.useFakeTimers();
  const t = world({
    [here]: { channels: ["general"], answer: "absent" },
    [there]: { channels: ["general"], answer: "found" },
    [third]: { channels: ["general"], answer: "hang" },
  });
  const lookup = look(t.communities);
  await vi.advanceTimersByTimeAsync(500);
  await expect(lookup).resolves.toEqual({
    here: "absent",
    found: [there],
    unchecked: [third],
    unheld: [],
    signIn: [],
    unanswered: [third],
  });
});

it("looks up a public channel this community's roster omits before missing", async () => {
  const t = world({
    [here]: { channels: [], lookup: "public", answer: "found" },
    [there]: { channels: ["general"], answer: "found" },
  });
  await expect(look(t.communities)).resolves.toMatchObject({
    here: "found",
    found: [],
  });
  expect(t.lookups).toEqual([here]);
  expect(t.reads).toEqual([here]);
});

it("counts a failed channel lookup here as unchecked, not absent", async () => {
  const t = world({
    [here]: { channels: [], lookup: "fails" },
    [there]: { channels: ["general"], answer: "absent" },
  });
  await expect(look(t.communities)).resolves.toMatchObject({
    here: "incomplete",
    found: [],
  });
  // Another community's own list never prompts a lookup there.
  expect(t.lookups).toEqual([here]);
  expect(t.reads).not.toContain(here);
});

it("reads nothing after a cancelled channel lookup answers", async () => {
  const t = world({
    [here]: { channels: [], lookup: "held", answer: "found" },
    [there]: { channels: ["general"], answer: "found" },
  });
  const cancel = new AbortController();
  const lookup = lookUpLink(t.communities, scope, link, cancel.signal);
  await vi.waitFor(() => expect(t.lookups).toEqual([here]));
  cancel.abort();
  await expect(lookup).resolves.toMatchObject({ here: "incomplete" });
  t.finishLookup();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(t.reads).toEqual([]);
});

it.each([
  ["live", "answers"],
  ["disconnected", "answers"],
  ["live", "fails"],
] as const)(
  "asks a %s replacement of the session whose channel lookup %s",
  async (replacement, outcome) => {
    const first = world({
      [here]: { channels: [], lookup: "held", answer: "absent" },
      [there]: { channels: ["general"], answer: "found" },
    });
    const next = world({
      [here]: {
        channels: ["general"],
        answer: "found",
        ...(replacement === "disconnected" && {
          session: "disconnected" as const,
        }),
      },
    });
    let replaced = false;
    const communities: LinkCommunities = {
      ...first.communities,
      retained: (partition) =>
        (replaced && partition.communityOrigin === here
          ? next
          : first
        ).communities.retained(partition),
    };
    const lookup = look(communities);
    await vi.waitFor(() => expect(first.lookups).toEqual([here]));
    replaced = true;
    first.held();
    // Retiring a session can fail the lookup it was running.
    first.finishLookup(
      outcome === "fails"
        ? new DOMException("Stale channel resolution", "AbortError")
        : undefined,
    );
    await expect(lookup).resolves.toMatchObject({
      here: replacement === "live" ? "found" : "incomplete",
    });
    // Nothing is read through the session that was replaced.
    expect(first.reads).not.toContain(here);
    expect(next.reads).toEqual(replacement === "live" ? [here] : []);
  },
);

it("ends a channel lookup still running at the deadline", async () => {
  vi.useFakeTimers();
  const t = world({
    [here]: { channels: [], lookup: "held" },
    [there]: { channels: ["general"], answer: "found" },
  });
  const lookup = look(t.communities);
  await vi.advanceTimersByTimeAsync(0);
  expect(t.lookupSignals.map((signal) => signal.aborted)).toEqual([false]);
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(lookup).resolves.toMatchObject({ here: "incomplete" });
  expect(t.lookupSignals.map((signal) => signal.aborted)).toEqual([true]);
});

it("doesn't wait for a community no badge has room to start", async () => {
  vi.useFakeTimers();
  const t = world({
    [here]: { channels: ["general"], answer: "absent" },
    [there]: { held: false, noRoom: true },
  });
  const lookup = look(t.communities);
  await vi.advanceTimersByTimeAsync(0);
  await expect(lookup).resolves.toMatchObject({
    here: "absent",
    unchecked: [there],
    unheld: [there],
  });
});

it("tells a failed read apart from a verified absence", async () => {
  const t = world({
    [here]: { channels: ["general"], answer: "error" },
    [there]: { channels: ["general"], answer: "absent" },
  });
  await expect(look(t.communities)).resolves.toMatchObject({
    here: "incomplete",
    found: [],
    unchecked: [],
  });
});

it("names a joined community with no session as unchecked once the wait ends", async () => {
  vi.useFakeTimers();
  const t = world({
    [here]: { channels: ["general"], answer: "absent" },
    [there]: { held: false },
  });
  const lookup = look(t.communities);
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(lookup).resolves.toEqual({
    here: "absent",
    found: [],
    unchecked: [there],
    unheld: [there],
    signIn: [],
  });
  expect(t.reads).toEqual([here]);
});

function routing(setup: Record<string, Community>) {
  const t = world(setup);
  const { navigation } = createNavigationController(createMemoryHistory());
  const notices = createLinkNotices();
  const inputs = new Set<() => void>();
  const links = createMessageLinkRouting(navigation, t.communities, notices, {
    waitMs: 1_000,
    readMs: 500,
    input(listener) {
      inputs.add(listener);
      return () => inputs.delete(listener);
    },
  });
  /** The host's own placement of `url` in this community. */
  const here = (url: string) => () => {
    const target = buzzLinkTarget(url, scope);
    if (!target) return false;
    void navigation.open(target);
    return true;
  };
  /** The person clicks or presses a key. */
  const interact = () => {
    for (const listener of [...inputs]) listener();
  };
  return {
    ...t,
    navigation,
    notices,
    links,
    here,
    local: here(href),
    interact,
    /** The visit on screen. */
    shown: () => navigation.snapshot().entry.target,
  };
}
/** The linked message, open in `communityOrigin`. */
const at = (communityOrigin: string) => ({
  kind: "conversation",
  channelId: "general",
  messageId: id,
  scope: { viewer, communityOrigin },
});
const home = { version: 1, kind: "home" } as const;

it("opens a link found only in another community there, with its thread", async () => {
  const r = routing({
    [here]: { channels: ["general"], answer: "absent" },
    [there]: { channels: ["general"], answer: "found" },
  });
  const root = "d".repeat(64);
  const url = `${href}&thread=${root}`;
  expect(r.links.route(url, scope, r.here(url))).toBe(true);
  await vi.waitFor(() =>
    expect(r.shown()).toEqual({
      version: 1,
      kind: "conversation",
      scope: { viewer, communityOrigin: there },
      channelId: "general",
      messageId: id,
      threadRootId: root,
      messageLink: true,
    }),
  );
});

it("leaves the page as it is for a verified miss", async () => {
  const r = routing({
    [here]: { channels: ["general"], answer: "absent" },
    [there]: { channels: ["general"], answer: "absent" },
  });
  expect(r.links.route(href, scope, r.local)).toBe(true);
  await vi.waitFor(() =>
    expect(r.notices.snapshot()).toMatchObject({ kind: "missing" }),
  );
  expect(r.notices.snapshot()?.retry).toBeUndefined();
  expect(r.shown()).toEqual(home);
});

it("offers a choice that tells same-named communities apart", async () => {
  const r = routing({
    [here]: { channels: ["general"], answer: "absent", name: "Team" },
    [there]: { channels: ["general"], answer: "found", name: "Team" },
    [third]: { channels: ["general"], answer: "found", name: "Other" },
  });
  r.links.route(href, scope, r.local);
  await vi.waitFor(() => expect(r.notices.snapshot()?.kind).toBe("choose"));
  const choice = r.notices.snapshot();
  expect(choice?.open.map(({ name }) => name)).toEqual([
    "Team (there.example)",
    "Other",
  ]);
  expect(r.shown()).toEqual(home);
  choice?.open[1]?.open();
  expect(r.shown()).toMatchObject(at(third));
  expect(r.notices.snapshot()).toBeUndefined();
});

it("offers Try again while a community couldn't answer, then finds it", async () => {
  const setup: Record<string, Community> = {
    [here]: { channels: ["general"], answer: "absent" },
    [there]: { channels: ["general"], answer: "error" },
  };
  const r = routing(setup);
  r.links.route(href, scope, r.local);
  await vi.waitFor(() => expect(r.notices.snapshot()?.kind).toBe("unchecked"));
  setup[there] = { channels: ["general"], answer: "found" };
  r.notices.snapshot()?.retry?.();
  await vi.waitFor(() => expect(r.shown()).toMatchObject(at(there)));
});

it("drops a lookup that a newer navigation overtakes", async () => {
  vi.useFakeTimers();
  const r = routing({
    [here]: { channels: ["general"], answer: "absent" },
    [there]: { channels: ["general"], answer: "hang" },
  });
  r.links.route(href, scope, r.local);
  // The person opens the visit on screen again.
  void r.navigation.open(home);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(r.shown()).toEqual(home);
  expect(r.notices.snapshot()).toBeUndefined();
});

it("never presents a link late over what the person did next", async () => {
  vi.useFakeTimers();
  const r = routing({
    [here]: { channels: ["general"], answer: "hang" },
    [there]: { channels: ["general"], answer: "found" },
  });
  r.links.route(href, scope, r.local);
  r.interact();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(r.shown()).toEqual(home);
  expect(r.notices.snapshot()).toBeUndefined();
});

it("offers Try again when the only other community is disconnected, reading nothing there", async () => {
  const r = routing({
    [here]: { channels: ["general"], answer: "absent" },
    [there]: {
      channels: ["general"],
      answer: "found",
      session: "disconnected",
    },
  });
  expect(r.links.route(href, scope, r.local)).toBe(true);
  await vi.waitFor(() => expect(r.notices.snapshot()?.kind).toBe("unchecked"));
  expect(r.notices.snapshot()?.retry).toBeDefined();
  expect(r.reads).toEqual([here]);
});

it("names a community beyond background unread that no session holds", async () => {
  const setup: Record<string, Community> = {
    [here]: { channels: ["general"], answer: "absent" },
  };
  for (let index = 1; index < 24; index++)
    setup[`https://c${index}.example`] = { channels: ["other"] };
  setup[there] = { held: false };
  const r = routing(setup);
  expect(r.links.route(href, scope, r.local)).toBe(true);
  await vi.waitFor(() =>
    expect(r.notices.snapshot()).toMatchObject({
      kind: "unchecked",
      unheld: ["there.example"],
    }),
  );
  // Asking again can't reach it; opening it can.
  expect(r.notices.snapshot()?.retry).toBeUndefined();
});

it("tells an ended sign-in apart from an absence, reading nothing there", async () => {
  const r = routing({
    [here]: { channels: ["general"], answer: "absent" },
    [there]: { channels: ["general"], answer: "found", session: "signed-out" },
  });
  expect(r.links.route(href, scope, r.local)).toBe(true);
  await vi.waitFor(() =>
    expect(r.notices.snapshot()).toMatchObject({
      kind: "unchecked",
      signIn: ["there.example"],
    }),
  );
  expect(r.reads).toEqual([here]);
});

it("keeps every shown link's reach current through one listener per session", () => {
  const setup: Record<string, Community> = {
    [here]: { channels: [] },
    [there]: { channels: ["random"] },
  };
  const r = routing(setup);
  expect(r.links.reaches(href, scope)).toBe(false);
  const first = vi.fn();
  const second = vi.fn();
  const stopFirst = r.links.subscribeReach(first);
  const stopSecond = r.links.subscribeReach(second);
  expect(r.following(there)).toBe(1);
  setup[there] = { channels: ["general"] };
  r.listed(there);
  expect(first).toHaveBeenCalledOnce();
  expect(second).toHaveBeenCalledOnce();
  expect(r.links.reaches(href, scope)).toBe(true);
  stopFirst();
  expect(r.following(there)).toBe(1);
  stopSecond();
  expect(r.following(there)).toBe(0);
  expect(r.reads).toEqual([]);
});

it("opens an incoming link here when this community can't answer yet, so it can recover", async () => {
  const r = routing({
    [here]: { channels: ["general"], session: "disconnected" },
    [there]: { channels: ["general"], answer: "absent" },
  });
  expect(r.links.route(href, scope, r.local, { recover: true })).toBe(true);
  await vi.waitFor(() => expect(r.shown()).toMatchObject(at(here)));
  expect(r.notices.snapshot()).toBeUndefined();
  expect(r.reads).toEqual([there]);
});

it("keeps an incoming link's sign-in guidance when this community signed the viewer out", async () => {
  const r = routing({
    [here]: { channels: ["general"], session: "signed-out" },
    [there]: { channels: ["general"], answer: "absent" },
  });
  r.links.route(href, scope, r.local, { recover: true });
  await vi.waitFor(() =>
    expect(r.notices.snapshot()).toMatchObject({
      kind: "unchecked",
      signIn: ["here.example"],
    }),
  );
  expect(r.notices.snapshot()?.retry).toBeUndefined();
  expect(r.shown()).toEqual(home);
});

it("clears its notice when a newer incoming link cancels it", async () => {
  const r = routing({
    [here]: { channels: ["general"], answer: "absent" },
    [there]: { channels: ["general"], answer: "absent" },
  });
  r.links.route(href, scope, r.local);
  await vi.waitFor(() => expect(r.notices.snapshot()?.kind).toBe("missing"));
  r.links.cancel();
  expect(r.notices.snapshot()).toBeUndefined();
});

it("presents a link no joined community holds here when its host shows it missing in place", async () => {
  const r = routing({
    [here]: { channels: ["general"], answer: "absent" },
    [there]: { channels: ["general"], answer: "absent" },
  });
  r.links.route(href, scope, r.local, { missingHere: true });
  await vi.waitFor(() => expect(r.shown()).toMatchObject(at(here)));
  expect(r.notices.snapshot()).toBeUndefined();
});

it("leaves a link to its host's own opener while placing it here", async () => {
  const r = routing({
    [here]: { channels: ["general"], answer: "found" },
    [there]: { channels: ["general"], answer: "found" },
  });
  // The host's opener routes the link again, as Open link's click does, and
  // places it itself when routing leaves it.
  const again = () => r.links.route(href, scope, r.local) || r.local();
  r.links.route(href, scope, again);
  await vi.waitFor(() => expect(r.shown()).toMatchObject(at(here)));
  await Promise.resolve();
  expect(r.reads).toEqual([here]);
});

it("keeps looking up a link while the visit on screen recovers by itself", async () => {
  const setup: Record<string, Community> = {
    [here]: { channels: ["general"], answer: "absent" },
    [there]: { list: "loading" },
  };
  const r = routing(setup);
  r.links.route(href, scope, r.local);
  await vi.waitFor(() => expect(r.reads).toEqual([here]));
  void r.navigation.retry();
  setup[there] = { channels: ["general"], answer: "found" };
  r.listed(there);
  await vi.waitFor(() => expect(r.shown()).toMatchObject(at(there)));
});

it("drops a lookup when the visit on screen is opened again rather than recovered", async () => {
  const setup: Record<string, Community> = {
    [here]: { channels: ["general"], answer: "absent" },
    [there]: { list: "loading" },
  };
  const r = routing(setup);
  r.links.route(href, scope, r.local);
  await vi.waitFor(() => expect(r.reads).toEqual([here]));
  void r.navigation.open(home);
  setup[there] = { channels: ["general"], answer: "found" };
  r.listed(there);
  await Promise.resolve();
  expect(r.reads).toEqual([here]);
  expect(r.shown()).toEqual(home);
});

it("places nothing once a newer intent cancels the lookup", async () => {
  vi.useFakeTimers();
  const r = routing({
    [here]: { channels: ["general"], answer: "hang" },
    [there]: { channels: ["general"], answer: "found" },
  });
  r.links.route(href, scope, r.local);
  r.links.cancel();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(r.shown()).toEqual(home);
  expect(r.notices.snapshot()).toBeUndefined();
});

it("leaves links that name nothing elsewhere to the caller", () => {
  const r = routing({
    [here]: { channels: ["general"] },
    [there]: { channels: ["random"] },
  });
  expect(r.links.route(href, scope, r.local)).toBe(false);
  expect(r.links.route("buzz://channel/general", scope, r.local)).toBe(false);
  expect(
    r.links.route(
      `${here}/open/message?channel=general&id=${id}`,
      scope,
      r.local,
    ),
  ).toBe(false);
  expect(r.reads).toEqual([]);
});

it("opens an HTTPS link in the joined community it names", () => {
  const r = routing({ [here]: {}, [there]: {} });
  expect(
    r.links.elsewhere(`${there}/open/message?channel=general&id=${id}`, viewer),
  ).toMatchObject({
    kind: "conversation",
    scope: { viewer, communityOrigin: there },
    messageId: id,
  });
  expect(
    r.links.elsewhere(
      `https://unjoined.example/open/message?channel=general&id=${id}`,
      viewer,
    ),
  ).toBeNull();
});

it.each(["other-room", "general", undefined])(
  "cold ready cached roster containing %s waits for live membership",
  async (savedChannel) => {
    vi.useFakeTimers();
    const setup: Record<string, Community> = {
      [here]: { channels: ["general"], answer: "absent" },
      [there]: {
        channels: savedChannel ? [savedChannel] : [],
        cachedList: true,
        answer: "found",
      },
    };
    const fixture = world(setup);
    const lookup = look(fixture.communities);
    let settled = false;
    void lookup.then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(0);
    const settledWhileCached = settled;
    const readsWhileCached = [...fixture.reads];

    setup[there] = { channels: ["general"], answer: "found" };
    fixture.listed(there);
    await vi.advanceTimersByTimeAsync(1_000);

    const result = await lookup;
    expect({ settledWhileCached, readsWhileCached, result }).toEqual({
      settledWhileCached: false,
      readsWhileCached: [here],
      result: {
        here: "absent",
        found: [there],
        unchecked: [],
        unheld: [],
        signIn: [],
      },
    });
    expect(fixture.reads).toEqual([here, there]);
  },
);

it("doesn't count this community's restored roster as a miss before the live one arrives", async () => {
  vi.useFakeTimers();
  const setup: Record<string, Community> = {
    [here]: { channels: [], cachedList: true },
    [there]: { channels: ["general"], answer: "found" },
  };
  const t = world(setup);
  let settled = false;
  const lookup = look(t.communities).finally(() => {
    settled = true;
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(settled).toBe(false);
  expect(t.reads).toEqual([]);
  setup[here] = { channels: ["general"], answer: "found" };
  t.listed(here);
  await expect(lookup).resolves.toMatchObject({ here: "found", found: [] });
  expect(t.reads).toEqual([here]);
});

it("asks this community again once it reconnects while another is still answering", async () => {
  const setup: Record<string, Community> = {
    [here]: {
      channels: ["general"],
      answer: "absent",
      session: "disconnected",
    },
    [there]: { list: "loading" },
  };
  const t = world(setup);
  const lookup = look(t.communities);
  await vi.waitFor(() => expect(t.following(there)).toBe(1));
  setup[here] = { channels: ["general"], answer: "absent" };
  t.held();
  setup[there] = { channels: ["general"], answer: "found" };
  t.listed(there);
  await expect(lookup).resolves.toMatchObject({
    here: "absent",
    found: [there],
    unchecked: [],
  });
  expect(t.reads).toEqual([here, there]);
});

it("keeps an incoming link retryable when a held community times out", async () => {
  vi.useFakeTimers();
  const fixture = routing({
    [here]: { channels: ["general"], session: "disconnected" },
    [there]: { channels: ["general"], answer: "hang" },
  });
  fixture.links.route(href, scope, fixture.local, { recover: true });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(fixture.reads).toEqual([there]);
  expect(fixture.shown()).toEqual(home);
  expect(fixture.notices.snapshot()).toMatchObject({
    kind: "unchecked",
    retry: expect.any(Function),
  });
});

it("keeps a confirmed match when the selected relay reconnects at the deadline", async () => {
  vi.useFakeTimers();
  const setup: Record<string, Community> = {
    [here]: { session: "disconnected" },
    [there]: { channels: ["general"], answer: "found" },
    [third]: { list: "loading" },
  };
  const fixture = world(setup);
  const lookup = look(fixture.communities);
  await vi.advanceTimersByTimeAsync(900);
  expect(fixture.reads).toEqual([there]);
  setup[here] = { list: "loading" };
  fixture.held();
  await vi.advanceTimersByTimeAsync(100);
  await expect(lookup).resolves.toMatchObject({
    here: "incomplete",
    found: [there],
    unchecked: [third],
  });
});

it.each<[string, Community]>([
  ["disconnected", { channels: ["general"], session: "disconnected" }],
  ["signed out", { channels: ["general"], session: "signed-out" }],
  ["without a session", { held: false, noRoom: true }],
])(
  "opens an incoming link here at once when the other community is %s",
  async (_case, other) => {
    vi.useFakeTimers();
    const r = routing({
      [here]: { channels: ["general"], session: "disconnected" },
      [there]: other,
    });
    r.links.route(href, scope, r.local, { recover: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(r.shown()).toMatchObject(at(here));
    expect(r.reads).toEqual([]);
    expect(r.notices.snapshot()).toBeUndefined();
  },
);

it("keeps an incoming link retryable when a held community's roster is still loading", async () => {
  vi.useFakeTimers();
  const fixture = routing({
    [here]: { session: "disconnected" },
    [there]: { list: "loading", channels: ["general"], answer: "found" },
  });
  expect(
    fixture.links.route(href, scope, fixture.local, { recover: true }),
  ).toBe(true);
  await vi.advanceTimersByTimeAsync(999);
  expect(fixture.shown()).toEqual(home);
  expect(fixture.notices.snapshot()).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1);
  expect(fixture.reads).toEqual([]);
  expect(fixture.notices.snapshot()).toMatchObject({
    kind: "unchecked",
    retry: expect.any(Function),
  });
  expect(fixture.shown()).toEqual(home);
});

it("keeps an incoming link retryable when the selected roster delays a reachable community", async () => {
  vi.useFakeTimers();
  const fixture = routing({
    [here]: { list: "loading" },
    [there]: { channels: ["general"], answer: "found" },
  });
  expect(
    fixture.links.route(href, scope, fixture.local, { recover: true }),
  ).toBe(true);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(fixture.reads).toEqual([]);
  expect(fixture.notices.snapshot()).toMatchObject({
    kind: "unchecked",
    retry: expect.any(Function),
  });
  expect(fixture.shown()).toEqual(home);
});

it.each(["local-miss", "offline"] as const)(
  "waits for a second live roster page after a restored omission (%s)",
  async (local) => {
    vi.useFakeTimers();
    const setup: Record<string, Community> = {
      [here]:
        local === "offline"
          ? { session: "disconnected" }
          : { channels: ["general"], answer: "absent" },
      [there]: { channels: [], cachedList: true },
    };
    const fixture = routing(setup);
    expect(
      fixture.links.route(href, scope, fixture.local, { recover: true }),
    ).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    setup[there] = {
      channels: ["other"],
      coverage: "partial",
      answer: "found",
    };
    fixture.listed(there);
    await vi.advanceTimersByTimeAsync(1);
    expect(fixture.shown()).toEqual(home);
    expect(fixture.notices.snapshot()).toBeUndefined();
    setup[there] = { channels: ["other", "general"], answer: "found" };
    fixture.listed(there);
    await vi.advanceTimersByTimeAsync(1);
    expect(fixture.reads).toContain(there);
    if (local === "offline") {
      expect(fixture.notices.snapshot()).toMatchObject({
        kind: "choose",
        open: [{ name: "there.example" }],
      });
    } else {
      expect(fixture.shown()).toMatchObject(at(there));
    }
  },
);

it.each(["verified", "error"] as const)(
  "doesn't wait on a partial roster whose read %s",
  async (roster) => {
    vi.useFakeTimers();
    const t = world({
      [here]: { channels: ["general"], answer: "absent" },
      [there]: { channels: ["other"], coverage: "partial", roster },
    });
    const lookup = look(t.communities);
    await vi.advanceTimersByTimeAsync(0);
    await expect(lookup).resolves.toMatchObject({
      here: "absent",
      found: [],
      unchecked: [there],
    });
  },
);

it("finishes when a pending roster reaches its cap without changing the channel list", async () => {
  vi.useFakeTimers();
  const setup: Record<string, Community> = {
    [here]: { channels: ["general"], answer: "absent" },
    [there]: { channels: ["other"], coverage: "partial", roster: "pending" },
  };
  const fixture = world(setup);
  const settled = vi.fn();
  void look(fixture.communities).then(settled);
  await vi.advanceTimersByTimeAsync(1);
  expect(settled).not.toHaveBeenCalled();
  setup[there] = { ...setup[there], roster: "deferred" };
  fixture.rosterChanged(there);
  await vi.advanceTimersByTimeAsync(1);
  expect(settled).toHaveBeenCalledWith(
    expect.objectContaining({
      here: "absent",
      found: [],
      unchecked: [there],
    }),
  );
  expect(fixture.reads).toEqual([here]);
});

it.each([
  ["opens it here", "public", at(here)],
  ["opens it where another community holds it", "none", at(there)],
] as const)(
  "looks up a channel this community's capped roster omits once the roster stops, and %s",
  async (_case, lookup, opened) => {
    const setup: Record<string, Community> = {
      [here]: {
        channels: ["other"],
        coverage: "partial",
        roster: "pending",
        lookup,
        answer: "found",
      },
      [there]: { channels: ["general"], answer: "found" },
    };
    const r = routing(setup);
    r.links.route(href, scope, r.local);
    await Promise.resolve();
    // Still paging: no lookup yet.
    expect(r.lookups).toEqual([]);
    // The roster stops at its cap without changing the list.
    setup[here] = { ...setup[here], roster: "verified" };
    r.rosterChanged(here);
    await vi.waitFor(() => expect(r.shown()).toMatchObject(opened));
    expect(r.lookups).toEqual([here]);
  },
);

it("looks a capped roster's omitted channel up again on Try again, and opens it here once the lookup answers", async () => {
  const setup: Record<string, Community> = {
    [here]: {
      channels: ["other"],
      coverage: "partial",
      roster: "verified",
      lookup: "fails",
      answer: "found",
    },
    [there]: { channels: ["general"], answer: "absent" },
  };
  const r = routing(setup);
  r.links.route(href, scope, r.local);
  await vi.waitFor(() =>
    expect(r.notices.snapshot()).toMatchObject({
      kind: "unchecked",
      retry: expect.any(Function),
    }),
  );
  expect(r.shown()).toEqual(home);
  setup[here] = { ...setup[here], lookup: "public" };
  r.notices.snapshot()?.retry?.();
  await vi.waitFor(() => expect(r.shown()).toMatchObject(at(here)));
  expect(r.lookups).toEqual([here, here]);
  expect(r.notices.snapshot()).toBeUndefined();
});

it("never looks up a channel another community's capped roster omits", async () => {
  const r = routing({
    [here]: { channels: ["general"], answer: "absent" },
    [there]: {
      channels: ["other"],
      coverage: "partial",
      roster: "verified",
      lookup: "public",
      answer: "found",
    },
  });
  r.links.route(href, scope, r.local);
  await vi.waitFor(() =>
    expect(r.notices.snapshot()).toMatchObject({ kind: "unchecked" }),
  );
  expect(r.lookups).toEqual([]);
  expect(r.reads).toEqual([here]);
});
