// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import type { RelaySession } from "../../features/relay/session";
import { STORE } from "../../plugins/community-store";
import { storeApprovals } from "./store-approvals";

const RELAY = "e".repeat(64);
const OWNER = "a".repeat(64);
const MEMBER = "b".repeat(64);
const ADDRESS = `30617:${OWNER}:${STORE}`;

type Event = {
  id: string;
  pubkey: string;
  kind: number;
  created_at: number;
  tags: string[][];
  content: string;
};
type Filter = Record<string, unknown> & {
  kinds?: number[];
  authors?: string[];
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
const sent = (id: string) =>
  event(
    MEMBER,
    1618,
    [
      ["a", ADDRESS],
      ["c", "c".repeat(40)],
    ],
    JSON.stringify({ id, name: "Example", apiVersion: 1 }),
  );

function sessionWith(events: Event[], viewer: string) {
  const changed = new Set<() => void>();
  const dispose = vi.fn();
  const session = {
    relayAuthor: RELAY,
    viewer,
    read: async (filters: readonly Filter[]) =>
      filters.flatMap((filter) =>
        events.filter(
          (item) =>
            (!filter.kinds || filter.kinds.includes(item.kind)) &&
            (!filter.authors || filter.authors.includes(item.pubkey)) &&
            (["d", "a", "e"] as const).every((name) => {
              const wanted = filter[`#${name}`] as string[] | undefined;
              return (
                !wanted ||
                item.tags.some(
                  (tag) => tag[0] === name && wanted.includes(tag[1] ?? ""),
                )
              );
            }),
        ),
      ),
    observe: () => ({
      subscribe(listener: () => void) {
        changed.add(listener);
        return () => changed.delete(listener);
      },
      refresh: async () => {},
      dispose,
    }),
    pluginStore: {
      merge: async () => ({ commit: "9".repeat(40) }),
      writer: {
        sign: async (template: Omit<Event, "id" | "pubkey">) =>
          event(viewer, template.kind, template.tags, template.content),
        publish: async (signed: Event) => {
          events.push(signed);
        },
      },
    },
  } as unknown as RelaySession;
  return {
    session,
    dispose,
    arrive(next: Event) {
      events.push(next);
      for (const listener of changed) listener();
    },
  };
}
const world = () => [
  event(RELAY, 13534, [
    ["member", OWNER, "owner"],
    ["member", MEMBER, "member"],
  ]),
  event(OWNER, 30617, [["d", STORE]]),
];
const plugins = (feed: ReturnType<typeof storeApprovals>) =>
  feed.snapshot().items.map((item) => item.plugin);

describe("storeApprovals", () => {
  it("shows the store's keeper what waits, as it arrives, until decided", async () => {
    const { session, arrive, dispose } = sessionWith(
      [...world(), sent("example.one")],
      OWNER,
    );
    const feed = storeApprovals(session);
    expect(storeApprovals(session)).toBe(feed);
    const stop = feed.subscribe(() => {});
    await vi.waitFor(() => expect(plugins(feed)).toEqual(["example.one"]));

    arrive(sent("example.two"));
    await vi.waitFor(() =>
      expect(plugins(feed)).toEqual(["example.two", "example.one"]),
    );

    for (const [index, item] of feed.snapshot().items.entries())
      await feed.decide(item, index === 0);
    expect(plugins(feed)).toEqual([]);

    stop();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("shows nothing to someone who doesn't keep the store", async () => {
    const { session } = sessionWith([...world(), sent("example.one")], MEMBER);
    const feed = storeApprovals(session);
    const stop = feed.subscribe(() => {});
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(plugins(feed)).toEqual([]);
    stop();
  });
});
