// @vitest-environment jsdom
// biome-ignore-all lint/style/noNonNullAssertion: Tests assert on fixtures they know exist.
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import * as React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import demoFixture from "./fixtures/index.demo.json";
import { accessSummary, INDEX_URL } from "./catalog";
import {
  communityListing,
  gitOrigin,
  legacySlugOf,
  listingSlug,
  loadCommunity,
  npub,
  pluginFolders,
  repositoryHeads,
  STORE,
  shortKey,
} from "./community";
import { apply } from "./index";

const desktop = vi.hoisted(() => ({ tauri: true }));
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => desktop.tauri }));
beforeEach(() => {
  desktop.tauri = true;
});

const RELAY = "e".repeat(64);
const OWNER = "a".repeat(64);
const VIEWER = "b".repeat(64);
const MEMBER = "f".repeat(64);
const COMMIT = "c".repeat(40);
const OTHER_COMMIT = "d".repeat(40);
const MERGED = "9".repeat(40);
const ORIGIN = "https://relay.example";
const ADDRESS = `30617:${OWNER}:${STORE}`;
const manifest = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    id: "example.shelf",
    name: "Shelf",
    apiVersion: 1,
    description: "Shared from a shelf.",
    ...overrides,
  });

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
    ["member", VIEWER, "member"],
    ["member", MEMBER, "member"],
  ]);
const announce = (author = OWNER) => event(author, 30617, [["d", STORE]]);
const removal = (author = OWNER) =>
  event(author, 5, [["a", `30617:${author}:${STORE}`]]);
const submission = (
  author: string,
  overrides: Record<string, unknown>,
  commit = OTHER_COMMIT,
) =>
  event(
    author,
    1618,
    [
      ["a", ADDRESS],
      ["p", OWNER],
      ["c", commit],
    ],
    manifest(overrides),
  );
const approval = (of: Event, author = OWNER) =>
  event(author, 1631, [
    ["e", of.id, "", "root"],
    ["a", ADDRESS],
  ]);
const plugin = (id: string, overrides: Record<string, unknown> = {}) => ({
  [`${id}/manifest.json`]: manifest({ id, ...overrides }),
  [`${id}/plugin.js`]: "",
});

function relayWith(
  options: {
    events?: Event[];
    files?: Record<string, string>;
    viewer?: string;
    status?: string;
    git?: boolean;
    origin?: string;
    hold?: Promise<void>;
    branch?: string | null;
    hashes?: boolean;
    movedAfterTree?: boolean;
    fails?: true | string;
    readme?: string;
  } = {},
) {
  const events = options.events ?? [roster(), announce()];
  const files = options.files ?? plugin("example.shelf");
  const viewer = options.viewer ?? VIEWER;
  const state = { fails: options.fails, head: COMMIT };
  let channelList = { channels: [{ id: "alpha" }, { id: "beta" }] };
  const channelListeners = new Set<() => void>();
  const running = { now: 0, most: 0 };
  const read = vi.fn(
    async (input: { owner: string; dtag: string; path?: string }) => {
      if (state.fails === true || (state.fails && state.fails === input.path))
        throw new Error("denied");
      running.most = Math.max(running.most, ++running.now);
      await new Promise((resolve) => setTimeout(resolve, 1));
      running.now--;
      await options.hold;
      return {
        head: options.movedAfterTree && input.path ? OTHER_COMMIT : state.head,
        branch: options.branch === undefined ? "main" : options.branch,
        files: Object.entries(files).map(([path, text]) => ({
          path,
          size: text.length,
          ...(options.hashes ? { hash: `blob:${text}` } : {}),
        })),
        readme: options.readme ?? null,
        file: input.path ? { content: files[input.path] ?? null } : null,
      };
    },
  );
  const tagged = (item: Event, filter: Filter, name: "d" | "a" | "e") =>
    !filter[`#${name}`] ||
    item.tags.some(
      (tag) => tag[0] === name && filter[`#${name}`]!.includes(tag[1]!),
    );
  const query = vi.fn(async (filters: readonly Filter[]) =>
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
    submit: vi.fn(),
    merge: vi.fn(async (_owner: string, _submission: unknown) => ({
      commit: MERGED,
    })),
    writer: {
      sign: vi.fn(async (template: Omit<Event, "id" | "pubkey">) => ({
        ...event(viewer, template.kind, template.tags, template.content),
      })),
      publish: vi.fn(async (signed: Event) => {
        events.push(signed);
      }),
    },
  };
  const session = {
    relayAuthor: RELAY,
    viewer,
    channels: {
      list: () => channelList,
      subscribeList: (listener: () => void) => {
        channelListeners.add(listener);
        return () => channelListeners.delete(listener);
      },
    },
    read: query,
    ...(options.git === false ? {} : { projectGit: { read }, pluginStore }),
  };
  return {
    read,
    running,
    events,
    files,
    state,
    pluginStore,
    setChannels(ids: string[]) {
      channelList = { channels: ids.map((id) => ({ id })) };
      for (const listener of channelListeners) listener();
    },
    relay: {
      snapshot: () => ({
        status: options.status ?? "ready",
        origin: options.origin ?? ORIGIN,
        viewer,
        session,
      }),
    },
  };
}
const contextWith = (relay: unknown) =>
  ({
    reflect: { get: (name: string) => (name === "relay" ? relay : undefined) },
  }) as never;
const load = (relay: unknown) =>
  loadCommunity(contextWith(relay), new AbortController().signal);

function page(
  relay: unknown,
  requestInstall = vi.fn(async (_source: unknown) => "installed"),
) {
  const registered: {
    component: React.ComponentType<{ navigation?: { target: unknown } }>;
  }[] = [];
  const services: Record<string, unknown> = {
    relay,
    pluginInstaller: { requestInstall },
  };
  apply({
    react: React,
    effect: vi.fn(),
    pages: {
      register: vi.fn((entry) => registered.push(entry)),
      subscribe: vi.fn(() => () => {}),
      snapshot: () => [],
    },
    navigation: { open: vi.fn(async () => ({ status: "opened" as const })) },
    host: {
      request: vi.fn(async (input: { url: string }) => {
        if (input.url !== INDEX_URL) throw new Error(`unexpected ${input.url}`);
        return { status: 200, headers: {}, body: JSON.stringify(demoFixture) };
      }),
    },
    reflect: { get: (name: string) => services[name] },
  } as never);
  return { Page: registered[0]!.component, requestInstall };
}
const settle = () =>
  act(async () => new Promise((resolve) => setTimeout(resolve, 20)));

afterEach(() => {
  cleanup();
  document.head.querySelectorAll("style[data-plugin]").forEach((style) => {
    style.remove();
  });
});

describe("pluginFolders", () => {
  const files = (...paths: string[]) => paths.map((path) => ({ path }));

  it("finds a built plugin at the root and in folders", () => {
    expect(
      pluginFolders(
        files(
          "manifest.json",
          "plugin.js",
          "tools/notes/manifest.json",
          "tools/notes/plugin.js",
        ),
      ),
    ).toEqual(["", "tools/notes"]);
  });

  it("skips a manifest without plugin.js, and dependencies", () => {
    expect(
      pluginFolders(
        files(
          "manifest.json",
          "src/manifest.json",
          "node_modules/x/manifest.json",
          "node_modules/x/plugin.js",
        ),
      ),
    ).toEqual([]);
  });
});

describe("communityListing", () => {
  const input = {
    origin: ORIGIN,
    owner: OWNER,
    dtag: "Shelf.Repo",
    folder: "",
    branch: "main",
    commit: COMMIT,
    readme: "# Shelf",
    member: "Ada",
    updatedAt: 1_800_000_000,
  };

  it("points the install at the relay repository and the read commit", () => {
    const listing = communityListing({
      ...input,
      folder: "tools/notes",
      manifest: manifest(),
    })!;
    expect(listing.source).toEqual({
      repository: `${ORIGIN}/git/${OWNER}/Shelf.Repo`,
      ref: "main",
      commit: COMMIT,
      path: "tools/notes",
    });
    expect(listing.slug).toMatch(/^[a-z0-9-]{1,120}$/);
    expect(listing.author).toEqual({ member: "Ada", npub: npub(OWNER) });
    expect(listing.official).toBe(false);
    expect(listing.verified).toBeUndefined();
  });

  it("tiers the declared access like the public index", () => {
    const tier = (host: unknown) =>
      communityListing({ ...input, manifest: manifest({ host }) })!.audit.tier;
    expect(tier(undefined)).toBe("low");
    expect(tier({ networkOrigins: ["https://api.example.com"] })).toBe(
      "medium",
    );
    expect(
      tier({ commands: [{ id: "status", program: "git", args: ["status"] }] }),
    ).toBe("high");
    expect(
      communityListing({
        ...input,
        manifest: manifest({
          host: { commands: [{ program: "git", args: ["status"] }] },
        }),
      })!.host.commands,
    ).toEqual(["git status"]);
  });

  it("shows every grant the install review would, and tiers by the full manifest", () => {
    const listing = (host: unknown) =>
      communityListing({ ...input, manifest: manifest({ host }) })!;
    for (const [host, line] of [
      [{ publicPages: true }, "Read link previews from any public website"],
      [{ publicImages: true }, "Load images from any public website"],
      [{ managedFiles: true }, "Save temporary files"],
      [{ agentExecution: ["codex"] }, "Run codex agents on another host"],
      [{ agentPromptSections: ["tools"] }, "Replace agent instructions: tools"],
      [
        {
          federatedIdentity: {
            authority: "https://sso.example",
            operations: [],
          },
        },
        "Call https://sso.example with your community session",
      ],
      [{ futureGrant: { any: true } }, "Unrecognized access: futureGrant"],
    ] as const) {
      const shown = listing(host);
      expect(accessSummary(shown.host)).toContain(line);
      expect(shown.audit.tier).toBe("high");
    }
    expect(accessSummary(listing({ publicPages: false }).host)).toEqual([]);
    expect(listing({ publicPages: false }).audit.tier).toBe("low");
  });

  it("refuses an origin it can't show as written, so less access is never implied", () => {
    for (const networkOrigins of [
      ["http://api.example.com"],
      ["https://*.example.com"],
      ["https://ok.example.com", "https://example.com/path"],
      [7],
      "https://example.com",
    ])
      expect(
        communityListing({
          ...input,
          manifest: manifest({ host: { networkOrigins } }),
        }),
      ).toBeNull();
  });

  it("refuses names that don't belong in an install address", () => {
    const ok = { ...input, manifest: manifest() };
    expect(communityListing(ok)).not.toBeNull();
    for (const dtag of [
      "a/b",
      "a b",
      "../x",
      "x?y=1",
      "x#y",
      "",
      "x".repeat(65),
    ])
      expect(communityListing({ ...ok, dtag })).toBeNull();
    for (const origin of [
      "http://relay.example",
      "ws://relay.example",
      "https://relay.example/x",
      "https://user@relay.example",
    ])
      expect(communityListing({ ...ok, origin })).toBeNull();
    for (const folder of ["../up", "a//b", "a/./b", "a b"])
      expect(communityListing({ ...ok, folder })).toBeNull();
    for (const branch of ["a..b", "/main", "main/", "ma in", "x".repeat(101)])
      expect(communityListing({ ...ok, branch })).toBeNull();
    expect(communityListing({ ...ok, owner: "A".repeat(64) })).toBeNull();
    expect(communityListing({ ...ok, commit: "main" })).toBeNull();
    expect(
      communityListing({
        ...ok,
        manifest: manifest({ pad: "x".repeat(256 * 1024) }),
      }),
    ).toBeNull();
  });

  it("keeps shelf slugs apart from public ones", () => {
    const slug = communityListing({
      ...input,
      dtag: "github-com--block--buzz-app",
      manifest: manifest(),
    })!.slug;
    expect(slug.startsWith("shared-")).toBe(true);
    expect(
      demoFixture.plugins.some(
        (plugin) => plugin.slug === slug || plugin.slug.startsWith("shared-"),
      ),
    ).toBe(false);
  });

  it("gives folders whose names differ only in punctuation their own routes", () => {
    const slugs = [
      ["tools-foo", ""],
      ["tools", "foo"],
      ["tools", "foo-bar"],
      ["tools", "foo/bar"],
      ["tools--foo", ""],
      ["Tools", "foo"],
      ["tools", "Foo"],
    ].map(([dtag, folder]) => {
      const listing = communityListing({
        ...input,
        dtag: dtag!,
        folder: folder!,
        manifest: manifest(),
      })!;
      expect(listing.slug).toBe(listingSlug(OWNER, dtag!, folder!));
      expect(listing.slug).toMatch(/^[a-z0-9-]{1,120}$/);
      return listing.slug;
    });
    expect(new Set(slugs).size).toBe(slugs.length);
    expect(listingSlug(OWNER, "tools", "foo")).not.toBe(
      listingSlug("b".repeat(64), "tools", "foo"),
    );
    expect(listingSlug(OWNER, "tools", "foo")).toBe(
      listingSlug(OWNER, "tools", "foo"),
    );
  });

  it("recomputes the route links that were copied before the route held the whole key", () => {
    const old = (folder: string) =>
      `shared-${OWNER.slice(0, 16)}-tools--${folder}`;
    const slash = communityListing({
      ...input,
      dtag: "tools",
      folder: "foo",
      manifest: manifest(),
    })!;
    expect(legacySlugOf(slash)).toBe(old("foo"));
  });

  it("rejects a manifest that isn't JSON or has no valid id", () => {
    expect(communityListing({ ...input, manifest: "{" })).toBeNull();
    expect(
      communityListing({ ...input, manifest: manifest({ id: "Bad_Id" }) }),
    ).toBeNull();
  });
});

describe("keys and origins", () => {
  it("encodes a member's key as an npub", () => {
    const key = npub(
      "3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d",
    );
    expect(key).toBe(
      "npub180cvv07tjdrrgpa0j7j7tmnyl2yr6yr7l8j4s3evf6u64th6gkwsyjh6w6",
    );
    expect(shortKey(key)).toBe("npub180cvv…h6w6");
  });

  it("serves repositories only from a community on TLS", () => {
    expect(gitOrigin("https://relay.example")).toBe("https://relay.example");
    expect(gitOrigin("wss://relay.example:8443")).toBe(
      "https://relay.example:8443",
    );
    for (const origin of [
      "ws://relay.example",
      "http://relay.example",
      "https://relay.example/x",
      "https://a:b@relay.example",
      "nope",
    ])
      expect(gitOrigin(origin)).toBeNull();
  });
});

describe("loadCommunity", () => {
  it("lists each plugin folder of the owner's store, on the branch and commit the Git snapshot names", async () => {
    const { relay, read } = relayWith({
      files: {
        ...plugin("example.shelf"),
        ...plugin("example.notes", { name: "Notes" }),
        "README.md": "About the store.",
      },
      readme: "About the store.",
    });
    const listings = await load(relay);
    expect(listings.map((listing) => listing.name)).toEqual(["Notes", "Shelf"]);
    expect(listings[1]).toMatchObject({
      id: "example.shelf",
      author: { member: "this community", npub: npub(OWNER) },
      source: {
        repository: `${ORIGIN}/git/${OWNER}/${STORE}`,
        ref: "main",
        commit: COMMIT,
        path: "example.shelf",
      },
    });
    // A plugin in a folder never borrows the store's README.
    expect(listings[1]!.description).toBeUndefined();
    expect(read.mock.calls.every(([input]) => input.owner === OWNER)).toBe(
      true,
    );
  });

  it("prefers a store the relay signs over the owner's", async () => {
    const { relay, read } = relayWith({
      events: [roster(), announce(), announce(RELAY)],
    });
    const [listing] = await load(relay);
    expect(listing!.source.repository).toBe(`${ORIGIN}/git/${RELAY}/${STORE}`);
    expect(read.mock.calls.every(([input]) => input.owner === RELAY)).toBe(
      true,
    );
  });

  it("ignores a repository of the store's name that another member keeps", async () => {
    const { relay, read } = relayWith({
      events: [roster(), announce(MEMBER), announce(VIEWER)],
    });
    expect(await load(relay)).toEqual([]);
    expect(read).not.toHaveBeenCalled();
  });

  it("lists nothing once the store's announcement is deleted", async () => {
    const { relay, read } = relayWith({
      events: [roster(), announce(), removal()],
    });
    expect(await load(relay)).toEqual([]);
    expect(read).not.toHaveBeenCalled();
  });

  it("does not let a member delete the owner's store", async () => {
    const { relay } = relayWith({
      events: [roster(), announce(), event(MEMBER, 5, [["a", ADDRESS]])],
    });
    expect(await load(relay)).toHaveLength(1);
  });

  it("reads the tree once and each manifest as one file at HEAD, never at a commit", async () => {
    const { relay, read } = relayWith();
    await load(relay);
    expect(read.mock.calls.map(([input]) => input)).toEqual([
      { owner: OWNER, dtag: STORE },
      { owner: OWNER, dtag: STORE, path: "example.shelf/manifest.json" },
    ]);
  });

  it("drops a manifest read after HEAD moved past the commit it lists, and does not remember it", async () => {
    const { relay, read } = relayWith({ movedAfterTree: true });
    expect(await load(relay)).toEqual([]);
    expect(await load(relay)).toEqual([]);
    expect(read).toHaveBeenCalledTimes(4);
  });

  it("lists nothing from a store whose snapshot has no usable default branch", async () => {
    expect(await load(relayWith({ branch: null }).relay)).toEqual([]);
  });

  it("keeps what it read when a later read fails", async () => {
    const { relay } = relayWith({
      files: {
        ...plugin("example.shelf"),
        ...plugin("example.notes", { name: "Notes" }),
      },
      fails: "example.notes/manifest.json",
    });
    expect((await load(relay)).map((listing) => listing.name)).toEqual([
      "Shelf",
    ]);
  });

  it("is empty when the store itself can't be read", async () => {
    expect(await load(relayWith({ fails: true }).relay)).toEqual([]);
  });

  it("remembers manifests by content, so a merge re-reads only the plugin it changed", async () => {
    const { relay, read, files, state } = relayWith({
      hashes: true,
      files: {
        ...plugin("example.shelf"),
        ...plugin("example.notes", { name: "Notes" }),
      },
    });
    await load(relay);
    expect(read).toHaveBeenCalledTimes(3);
    state.head = OTHER_COMMIT;
    files["example.notes/manifest.json"] = manifest({
      id: "example.notes",
      name: "Notes 2",
    });
    const listings = await load(relay);
    expect(read.mock.calls.slice(3).map(([input]) => input.path)).toEqual([
      undefined,
      "example.notes/manifest.json",
    ]);
    expect(listings.map((listing) => listing.name)).toEqual([
      "Notes 2",
      "Shelf",
    ]);
    expect(listings[1]!.source.commit).toBe(OTHER_COMMIT);
  });

  it("reads a manifest once per commit where the host names no content", async () => {
    const { relay, read } = relayWith();
    await load(relay);
    await load(relay);
    expect(read.mock.calls.map(([input]) => input.path)).toEqual([
      undefined,
      "example.shelf/manifest.json",
      undefined,
    ]);
  });

  it("lists at most sixty plugins, reading two at a time", async () => {
    const files = Object.assign(
      {},
      ...Array.from({ length: 70 }, (_, index) =>
        plugin(`example.p${String(index).padStart(2, "0")}`),
      ),
    );
    const { relay, read, running } = relayWith({ files });
    expect(await load(relay)).toHaveLength(60);
    expect(read).toHaveBeenCalledTimes(61);
    expect(running.most).toBe(2);
  });

  it("lists nothing from a community that isn't on TLS", async () => {
    const { relay, read } = relayWith({ origin: "http://relay.example" });
    expect(await load(relay)).toEqual([]);
    expect(read).not.toHaveBeenCalled();
  });

  it("is empty when the community isn't ready or this Buzz can't read repositories", async () => {
    expect(await load(relayWith({ status: "connecting" }).relay)).toEqual([]);
    expect(await load(relayWith({ git: false }).relay)).toEqual([]);
    expect(await load(undefined)).toEqual([]);
  });
});

describe("what the store says now", () => {
  it("changes when a submission is approved, and is empty once the store is deleted", async () => {
    const { relay, events } = relayWith();
    const context = contextWith(relay);
    const before = await repositoryHeads(context);
    expect([...before!.keys()]).toEqual([`${OWNER}/${STORE}`]);
    expect(await repositoryHeads(context)).toEqual(before);
    events.push(approval(submission(MEMBER, { id: "example.notes" })));
    const merged = await repositoryHeads(context);
    expect(merged!.get(`${OWNER}/${STORE}`)).not.toBe(
      before!.get(`${OWNER}/${STORE}`),
    );
    events.push(removal());
    expect((await repositoryHeads(context))!.size).toBe(0);
  });

  it("is unavailable when the community isn't ready", async () => {
    const { relay } = relayWith({ status: "connecting" });
    expect(await repositoryHeads(contextWith(relay))).toBeNull();
  });
});

describe("From this community", () => {
  it("shows the store's plugins above the public ones and installs from the store's folder", async () => {
    const { Page, requestInstall } = page(relayWith().relay);
    await act(async () => render(<Page />));
    const heading = await screen.findByRole("heading", {
      name: "From this community",
    });
    const card = screen
      .getByText("Shelf", { selector: ".bm-card-name" })
      .closest(".bm-card") as HTMLElement;
    expect(
      heading.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(within(card).getByText(/by this community/)).toBeTruthy();
    await act(async () =>
      fireEvent.click(
        within(card).getByRole("button", { name: "Add to Buzz" }),
      ),
    );
    expect(requestInstall).toHaveBeenCalledWith({
      repository: `${ORIGIN}/git/${OWNER}/${STORE}`,
      reference: "main",
      commit: COMMIT,
      path: "example.shelf",
    });
  });

  it("has no shelf when the community has no store", async () => {
    const { Page } = page(relayWith({ events: [roster()] }).relay);
    await act(async () => render(<Page />));
    await screen.findByRole("heading", {
      name: "Community Marketplace",
      level: 1,
    });
    await settle();
    expect(
      screen.queryByRole("heading", { name: "From this community" }),
    ).toBeNull();
  });

  it("says on the listing page that the community's owner approved it", async () => {
    const { relay } = relayWith();
    const listing = (await load(relay))[0]!;
    const { Page } = page(relay);
    await act(async () =>
      render(
        <Page
          navigation={{ target: { route: { params: { slug: listing.slug } } } }}
        />,
      ),
    );
    expect(
      await screen.findByRole("heading", { name: "Shelf", level: 1 }),
    ).toBeTruthy();
    const audit = screen.getByLabelText("Audit");
    expect(
      within(audit).getByText(
        "This plugin is in this community's store. The community's owner approved it.",
      ),
    ).toBeTruthy();
    expect(within(audit).queryByText(/hasn't cleared/)).toBeNull();
  });

  it("opens the public listing when a store listing claims its slug", async () => {
    const publicListing = demoFixture.plugins[0]!;
    const { Page } = page(relayWith().relay);
    await act(async () =>
      render(
        <Page
          navigation={{
            target: { route: { params: { slug: publicListing.slug } } },
          }}
        />,
      ),
    );
    expect(
      await screen.findByRole("heading", {
        name: publicListing.name,
        level: 1,
      }),
    ).toBeTruthy();
  });

  it("browses the shelf, with a note, for a link copied before routes carried the whole key", async () => {
    const { relay } = relayWith();
    const listing = (await load(relay))[0]!;
    const { Page } = page(relay);
    await act(async () =>
      render(
        <Page
          navigation={{
            target: { route: { params: { slug: legacySlugOf(listing) } } },
          }}
        />,
      ),
    );
    expect(
      await screen.findByRole("heading", { name: "From this community" }),
    ).toBeTruthy();
    expect(screen.getByRole("status").textContent).toMatch(/out of date/);
  });

  it("reads again when the channels change, without waiting for the connection to", async () => {
    const { relay, setChannels, read } = relayWith();
    const { Page } = page(relay);
    await act(async () => render(<Page />));
    await screen.findByRole("heading", { name: "From this community" });
    const reads = read.mock.calls.length;
    await act(async () => setChannels(["alpha"]));
    await screen.findByRole("heading", { name: "From this community" });
    expect(read.mock.calls.length).toBeGreaterThan(reads);
  });

  it("ignores a read that finishes after the store is gone", async () => {
    let release: () => void = () => {};
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { relay, events, setChannels } = relayWith({ hold });
    const { Page } = page(relay);
    await act(async () => render(<Page />));
    await settle();
    events.push(removal());
    await act(async () => setChannels(["alpha"]));
    await act(async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(
      screen.queryByText("Shelf", { selector: ".bm-card-name" }),
    ).toBeNull();
  });

  describe("while the page stays open", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });
    const tick = () =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
        await new Promise((resolve) => setTimeout(resolve, 20));
      });

    it("shows a plugin approved elsewhere without being reopened", async () => {
      const { relay, events, files } = relayWith();
      const { Page } = page(relay);
      await act(async () => render(<Page />));
      await screen.findByRole("heading", { name: "From this community" });
      Object.assign(files, plugin("example.notes", { name: "Jotter" }));
      events.push(approval(submission(MEMBER, { id: "example.notes" })));
      await tick();
      expect(
        await screen.findByText("Jotter", { selector: ".bm-card-name" }),
      ).toBeTruthy();
      expect(
        screen.getByText("Shelf", { selector: ".bm-card-name" }),
      ).toBeTruthy();
    });

    it("clears the shelf when the store is deleted", async () => {
      const { relay, events } = relayWith();
      const { Page } = page(relay);
      await act(async () => render(<Page />));
      await screen.findByRole("heading", { name: "From this community" });
      events.push(removal());
      await tick();
      expect(
        screen.queryByRole("heading", { name: "From this community" }),
      ).toBeNull();
    });

    it("leaves the shelf alone while the store says nothing new", async () => {
      const { relay, read } = relayWith();
      const { Page } = page(relay);
      await act(async () => render(<Page />));
      await screen.findByRole("heading", { name: "From this community" });
      const reads = read.mock.calls.length;
      await tick();
      expect(read.mock.calls.length).toBe(reads);
      expect(
        screen.getByRole("heading", { name: "From this community" }),
      ).toBeTruthy();
    });

    it("stops asking once the page is gone", async () => {
      const { relay, events, read } = relayWith();
      const { Page } = page(relay);
      const view = render(<Page />);
      await screen.findByRole("heading", { name: "From this community" });
      view.unmount();
      const reads = read.mock.calls.length;
      events.push(approval(submission(MEMBER, { id: "example.notes" })));
      await tick();
      expect(read.mock.calls.length).toBe(reads);
    });
  });
});

describe("Waiting for approval", () => {
  const waiting = () => {
    const notes = submission(MEMBER, {
      id: "example.notes",
      name: "Jotter",
      description: "Keeps notes.",
    });
    const timer = submission(VIEWER, { id: "example.timer", name: "Timer" });
    return { notes, timer, events: [roster(), announce(), notes, timer] };
  };
  const open = async (viewer: string, events: Event[]) => {
    const fixture = relayWith({ viewer, events });
    const { Page } = page(fixture.relay);
    await act(async () => render(<Page />));
    await screen.findByRole("heading", { name: "From this community" });
    await settle();
    return fixture;
  };
  const row = (name: string) =>
    screen
      .getByText(name, { selector: ".bm-pending .bm-card-name" })
      .closest("li") as HTMLElement;

  it("shows the owner every submission, with what it asks for and both decisions", async () => {
    const { notes, events } = waiting();
    await open(OWNER, events);
    expect(
      screen.getByRole("heading", { name: "Waiting for approval" }),
    ).toBeTruthy();
    const item = row("Jotter");
    expect(item.textContent).toContain("Keeps notes.");
    expect(item.textContent).toContain("example.notes");
    expect(item.querySelector("pre")!.textContent).toBe(notes.content);
    expect(within(item).getByRole("button", { name: "Approve" })).toBeTruthy();
    expect(within(item).getByRole("button", { name: "Decline" })).toBeTruthy();
    expect(
      within(row("Timer")).getByRole("button", { name: "Approve" }),
    ).toBeTruthy();
  });

  it("shows a member only their own, which they can withdraw but not approve", async () => {
    const { timer, events } = waiting();
    const { pluginStore, events: published } = await open(VIEWER, events);
    expect(
      screen.queryByText("Jotter", { selector: ".bm-pending .bm-card-name" }),
    ).toBeNull();
    const item = row("Timer");
    expect(item.textContent).toContain("sent by you");
    expect(within(item).queryByRole("button", { name: "Approve" })).toBeNull();
    expect(item.querySelector("pre")).toBeNull();
    await act(async () =>
      fireEvent.click(within(item).getByRole("button", { name: "Withdraw" })),
    );
    expect(pluginStore.merge).not.toHaveBeenCalled();
    expect(published.at(-1)).toMatchObject({
      kind: 1632,
      pubkey: VIEWER,
      tags: expect.arrayContaining([["e", timer.id, "", "root"]]),
    });
    expect(
      screen.queryByRole("heading", { name: "Waiting for approval" }),
    ).toBeNull();
  });

  it("shows nothing to a member who sent nothing, or once everything is decided", async () => {
    const { notes, timer, events } = waiting();
    await open(MEMBER, [
      ...events,
      event(OWNER, 1632, [["e", notes.id, "", "root"]]),
    ]);
    expect(
      screen.queryByRole("heading", { name: "Waiting for approval" }),
    ).toBeNull();
    cleanup();
    await open(OWNER, [
      ...events,
      approval(notes),
      event(OWNER, 1632, [["e", timer.id, "", "root"]]),
    ]);
    expect(
      screen.queryByRole("heading", { name: "Waiting for approval" }),
    ).toBeNull();
  });

  it("approves by merging exactly what was shown, records it, and puts the plugin on the shelf", async () => {
    const { notes, events } = waiting();
    const fixture = await open(OWNER, events);
    fixture.pluginStore.merge.mockImplementation(async () => {
      Object.assign(fixture.files, plugin("example.notes", { name: "Jotter" }));
      return { commit: MERGED };
    });
    await act(async () =>
      fireEvent.click(
        within(row("Jotter")).getByRole("button", { name: "Approve" }),
      ),
    );
    expect(fixture.pluginStore.merge).toHaveBeenCalledTimes(1);
    expect(fixture.pluginStore.merge.mock.calls[0]!.slice(0, 2)).toEqual([
      OWNER,
      expect.objectContaining({
        plugin: "example.notes",
        commit: OTHER_COMMIT,
        manifest: notes.content,
      }),
    ]);
    expect(fixture.events.at(-1)).toMatchObject({
      kind: 1631,
      pubkey: OWNER,
      tags: [
        ["e", notes.id, "", "root"],
        ["p", MEMBER],
        ["a", ADDRESS],
        ["merge-commit", MERGED],
      ],
    });
    expect(
      await screen.findByText("Jotter", { selector: ".bm-card .bm-card-name" }),
    ).toBeTruthy();
    expect(
      screen.queryByText("Jotter", { selector: ".bm-pending .bm-card-name" }),
    ).toBeNull();
    expect(row("Timer")).toBeTruthy();
  });

  it("declines without touching the store", async () => {
    const { notes, events } = waiting();
    const fixture = await open(OWNER, events);
    await act(async () =>
      fireEvent.click(
        within(row("Jotter")).getByRole("button", { name: "Decline" }),
      ),
    );
    expect(fixture.pluginStore.merge).not.toHaveBeenCalled();
    expect(fixture.events.at(-1)).toMatchObject({
      kind: 1632,
      tags: expect.arrayContaining([["e", notes.id, "", "root"]]),
    });
    expect(
      screen.queryByText("Jotter", { selector: ".bm-pending .bm-card-name" }),
    ).toBeNull();
  });

  it("says why an approval failed, records nothing, and keeps it waiting", async () => {
    const { events } = waiting();
    const fixture = await open(OWNER, events);
    fixture.pluginStore.merge.mockRejectedValue(
      Object.assign(new Error("refused"), { status: 409 }),
    );
    await act(async () =>
      fireEvent.click(
        within(row("Jotter")).getByRole("button", { name: "Approve" }),
      ),
    );
    expect(screen.getByRole("alert").textContent).toBe(
      "This submission is not what was shown. Nothing was added.",
    );
    expect(fixture.pluginStore.writer.publish).not.toHaveBeenCalled();
    expect(row("Jotter")).toBeTruthy();
  });
});

describe("Add your plugin, with a community store", () => {
  async function dialogWith(relay: unknown) {
    const { Page } = page(relay);
    await act(async () => render(<Page />));
    fireEvent.click(
      await screen.findByRole("button", { name: "Add your plugin" }),
    );
    return screen.getByRole("dialog", { name: "Add your plugin" });
  }

  it("leads with this community: try it from its folder, then submit it for the owner to approve", async () => {
    const dialog = await dialogWith(relayWith().relay);
    expect(
      within(dialog)
        .getByRole("button", { name: "This community" })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    expect(dialog.textContent).toContain("Submit to community store");
    expect(dialog.textContent).toContain(
      "The community's owner decides whether it joins the store.",
    );
    expect(dialog.textContent).toContain("From this community");
    expect(within(dialog).queryByRole("textbox")).toBeNull();
  });

  it("keeps what is typed in the public form", async () => {
    const dialog = await dialogWith(relayWith().relay);
    fireEvent.click(within(dialog).getByRole("button", { name: "Everyone" }));
    const [repository] = within(dialog).getAllByRole(
      "textbox",
    ) as HTMLInputElement[];
    fireEvent.change(repository!, { target: { value: "octo/plug" } });
    expect(
      (within(dialog).getAllByRole("textbox")[0] as HTMLInputElement).value,
    ).toBe("octo/plug");
    expect(within(dialog).getAllByRole("textbox")[0]).toBe(repository);
  });

  it("offers only the public form when this Buzz can't read repositories", async () => {
    const dialog = await dialogWith(relayWith({ git: false }).relay);
    expect(
      within(dialog).queryByRole("button", { name: "This community" }),
    ).toBeNull();
    expect(within(dialog).getAllByRole("textbox")).toHaveLength(2);
  });
});
