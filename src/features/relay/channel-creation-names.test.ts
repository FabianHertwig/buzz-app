// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { EventTemplate } from "nostr-tools";
import type { ChannelCreationInput } from "../channel-templates/setup";
import type { RelayEvent } from "./events";
import { channelTemplates } from "../channel-templates/local";
import { createRelaySession } from "./session";
import { keypair, metadata, roster, signed } from "./testing";

beforeEach(() => {
  localStorage.clear();
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: {
      request: async (_key: string, _opts: unknown, run: () => unknown) =>
        run(),
    },
  });
});
afterEach(() => {
  Reflect.deleteProperty(navigator, "locks");
  localStorage.clear();
});

const paths = ["ordinary", "kit", "template"] as const;
function fixture(path: (typeof paths)[number]) {
  const viewer = keypair(),
    relay = keypair();
  const published: RelayEvent[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const sign = vi.fn(async (template: EventTemplate) =>
    signed(viewer, template),
  );
  const publish = vi.fn(async (event: RelayEvent) => {
    await gate;
    published.push(event);
  });
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      media: () => undefined,
      query: async () =>
        published.flatMap((event) => {
          const id = event.tags.find(([key]) => key === "h")?.[1] ?? "";
          const name = event.tags.find(([key]) => key === "name")?.[1] ?? "";
          return [
            event,
            metadata(relay, id, name, undefined, [["private"]]),
            roster(relay, id, [viewer.pubkey]),
          ];
        }),
      writer: { kinds: [9, 9000, 9007], sign, publish },
      ...(path !== "ordinary"
        ? { channelKit: { decode: async () => [], prepare: async () => "" } }
        : {}),
    },
    { outboxStorage: { load: () => [], save: () => {} } },
  );
  const input = (name: string): ChannelCreationInput => ({
    name,
    visibility: "private",
    ...(path === "template"
      ? { setup: { canvas: "", agents: [], groupId: "", templateId: "daily" } }
      : {}),
  });
  return { owner, sign, publish, release, input };
}

// Every path canonicalizes in `create` before it builds its command, so the
// ordinary path carries the spellings; kit also keeps the astral length case.
it.each([
  ...paths.map((path) => ({
    path,
    name: "  # Release  ",
    expected: "Release",
  })),
  {
    path: "ordinary" as const,
    name: "\u0085# \u0085#Release\u0085",
    expected: "Release",
  },
  {
    path: "ordinary" as const,
    name: "\ufeffRelease\ufeff",
    expected: "\ufeffRelease\ufeff",
  },
  {
    path: "ordinary" as const,
    name: `\u0085#${"😀".repeat(120)}\u0085`,
    expected: "😀".repeat(120),
  },
  {
    path: "kit" as const,
    name: `\u0085#${"😀".repeat(120)}\u0085`,
    expected: "😀".repeat(120),
  },
])(
  "$path creation keeps the relay-canonical name through signing and admission: $name",
  async ({ path, name, expected }) => {
    const f = fixture(path);
    const creating = f.owner.session.channelCreation.create(f.input(name));
    try {
      await vi.waitFor(() => expect(f.publish).toHaveBeenCalledOnce());
      const command = f.sign.mock.calls[0]?.[0];
      expect(command?.tags).toContainEqual(["name", expected]);
      f.release();
      const id = await creating;
      expect(f.owner.session.channels.get?.(id)?.name).toBe(expected);
      expect(f.sign).toHaveBeenCalledOnce();
      // Let template completion retire its existing receipt before disposing.
      if (path !== "ordinary")
        await vi.waitFor(() =>
          expect(
            Object.keys(localStorage).filter((key) =>
              key.startsWith("buzz-channel-setup.v2:"),
            ),
          ).toHaveLength(0),
        );
    } finally {
      f.release();
      f.owner.dispose();
      await creating.catch(() => {});
    }
  },
);

it.each([
  ...paths.flatMap((path) =>
    ["\u0085# \u0085", "x".repeat(121)].map((name) => ({ path, name })),
  ),
  { path: "ordinary" as const, name: `\ufeff${"x".repeat(119)}\ufeff` },
])(
  "$path rejects empty/over-limit canonical names before signing: $name",
  async ({ path, name }) => {
    const f = fixture(path);
    try {
      await expect(
        f.owner.session.channelCreation.create(f.input(name)),
      ).rejects.toThrow(/name/);
      expect(f.sign).not.toHaveBeenCalled();
      expect(f.publish).not.toHaveBeenCalled();
    } finally {
      f.release();
      f.owner.dispose();
    }
  },
);

it("offers section and template only where template setup runs", () => {
  const ordinary = fixture("ordinary");
  const kit = fixture("kit");
  try {
    expect(
      "supportsSectionAndTemplate" in ordinary.owner.session.channelCreation,
    ).toBe(false);
    expect(kit.owner.session.channelCreation.supportsSectionAndTemplate).toBe(
      true,
    );
  } finally {
    ordinary.owner.dispose();
    kit.owner.dispose();
  }
});

it("refuses setup alongside a section or template", async () => {
  const f = fixture("template");
  try {
    await expect(
      f.owner.session.channelCreation.create({
        ...f.input("x"),
        template: "Daily",
      }),
    ).rejects.toThrow("not both");
    expect(f.sign).not.toHaveBeenCalled();
  } finally {
    f.owner.dispose();
  }
});

it("creates once for identical concurrent requests by template", async () => {
  const { id } = channelTemplates.save({
    name: "Daily",
    teams: [],
    agents: [],
    canvas: "",
  });
  const f = fixture("kit");
  const create = () =>
    f.owner.session.channelCreation.create({
      name: "Release",
      visibility: "private",
      template: " daily ",
    });
  const first = create();
  const second = f.owner.session.channelCreation.create({
    template: " daily ",
    visibility: "private",
    name: "  # Release  ",
  });
  try {
    await vi.waitFor(() => expect(f.publish).toHaveBeenCalledOnce());
    f.release();
    expect(await second).toBe(await first);
    expect(f.sign).toHaveBeenCalledOnce();
    expect(id).toBeTruthy();
  } finally {
    f.release();
    f.owner.dispose();
    await Promise.allSettled([first, second]);
  }
});

it("lists templates as one stable snapshot until they change, and says when", () => {
  const f = fixture("kit");
  const creation = f.owner.session.channelCreation;
  const changed = vi.fn();
  const stop = creation.subscribeTemplates(changed);
  try {
    const empty = creation.templates();
    expect(creation.templates()).toBe(empty);
    const { id } = channelTemplates.save({
      name: "Daily",
      teams: [],
      agents: [],
      canvas: "",
    });
    expect(changed).toHaveBeenCalled();
    const listed = creation.templates();
    expect(listed).toEqual([{ id, name: "Daily" }]);
    expect(Object.isFrozen(listed)).toBe(true);
    expect(Object.isFrozen(listed[0])).toBe(true);
    expect(creation.templates()).toBe(listed);
  } finally {
    stop();
    f.owner.dispose();
  }
});

it("keeps concurrent named requests apart when only their labels differ", async () => {
  channelTemplates.save({ name: "Daily", teams: [], agents: [], canvas: "" });
  const f = fixture("kit");
  const create = (labels?: string[]) =>
    f.owner.session.channelCreation.create({
      name: "Release",
      visibility: "private",
      ...(labels ? { labels } : {}),
      template: "Daily",
    });
  // This relay refuses labels, so a merged request would share one outcome.
  const labeled = create(["a"]);
  const plain = create();
  try {
    f.release();
    await expect(labeled).rejects.toThrow("labels");
    await expect(plain).resolves.toEqual(expect.any(String));
  } finally {
    f.release();
    f.owner.dispose();
    await Promise.allSettled([labeled, plain]);
  }
});

it.each([
  { other: { template: "Weekly" }, error: undefined },
  { other: { section: "Review", template: "Daily" }, error: "Sidebar" },
])(
  "keeps concurrent named requests apart when only their choice differs: %o",
  async ({ other, error }) => {
    channelTemplates.save({ name: "Daily", teams: [], agents: [], canvas: "" });
    channelTemplates.save({
      name: "Weekly",
      teams: [],
      agents: [],
      canvas: "",
    });
    const f = fixture("kit");
    const create = (names: { section?: string; template: string }) =>
      f.owner.session.channelCreation.create({
        name: "Release",
        visibility: "private",
        ...names,
      });
    const daily = create({ template: "Daily" });
    const changed = create(other);
    try {
      f.release();
      await expect(daily).resolves.toEqual(expect.any(String));
      if (error) await expect(changed).rejects.toThrow(error);
      else {
        expect(await changed).not.toBe(await daily);
        expect(f.sign).toHaveBeenCalledTimes(2);
      }
    } finally {
      f.release();
      f.owner.dispose();
      await Promise.allSettled([daily, changed]);
    }
  },
);

it("tries afresh after a named create rejects", async () => {
  const f = fixture("kit");
  const create = () =>
    f.owner.session.channelCreation.create({
      name: "Release",
      visibility: "private",
      template: "Daily",
    });
  try {
    await expect(create()).rejects.toMatchObject({
      code: "template_not_found",
    });
    expect(f.sign).not.toHaveBeenCalled();
    channelTemplates.save({ name: "Daily", teams: [], agents: [], canvas: "" });
    f.release();
    await expect(create()).resolves.toEqual(expect.any(String));
  } finally {
    f.release();
    f.owner.dispose();
  }
});

it.each([
  { ttlSeconds: Number.NaN },
  { ttlSeconds: Number.POSITIVE_INFINITY },
  { ttlSeconds: null },
  { description: null },
  { section: null },
  { section: "" },
  { template: " " },
  { labels: null },
  // biome-ignore lint/suspicious/noSparseArray: a hole is what this rejects
  { labels: [, "a"] },
  { labels: "ab" },
  { labels: 5 },
  { system: null },
  { migration: null },
])(
  "rejects an invalid named request alone, not with a valid one it would share a key with: %o",
  async (invalid) => {
    channelTemplates.save({ name: "Daily", teams: [], agents: [], canvas: "" });
    const f = fixture("kit");
    const base = { name: "Release", visibility: "private" as const };
    const valid = f.owner.session.channelCreation.create({
      ...base,
      template: "Daily",
    });
    const bad = f.owner.session.channelCreation.create({
      ...base,
      template: "Daily",
      ...invalid,
    } as unknown as ChannelCreationInput);
    try {
      await expect(bad).rejects.toThrow();
      f.release();
      await expect(valid).resolves.toEqual(expect.any(String));
      expect(f.sign).toHaveBeenCalledOnce();
    } finally {
      f.release();
      f.owner.dispose();
      await Promise.allSettled([valid, bad]);
    }
  },
);

it.each([
  { visibility: "open" as const },
  { description: "Notes" },
  { ttlSeconds: 3600 },
])(
  "keeps concurrent named requests apart when only one detail differs: %o",
  async (detail) => {
    channelTemplates.save({ name: "Daily", teams: [], agents: [], canvas: "" });
    const f = fixture("kit");
    const base = {
      name: "Release",
      visibility: "private" as const,
      template: "Daily",
    };
    const plain = f.owner.session.channelCreation.create(base);
    const changed = f.owner.session.channelCreation.create({
      ...base,
      ...detail,
    });
    try {
      f.release();
      expect(await changed).not.toBe(await plain);
      expect(f.sign).toHaveBeenCalledTimes(2);
    } finally {
      f.release();
      f.owner.dispose();
      await Promise.allSettled([plain, changed]);
    }
  },
);

it("refuses a named create before signing on a host without template setup", async () => {
  channelTemplates.save({ name: "Daily", teams: [], agents: [], canvas: "" });
  const f = fixture("ordinary");
  try {
    await expect(
      f.owner.session.channelCreation.create({
        name: "Release",
        visibility: "private",
        template: "Daily",
      }),
    ).rejects.toThrow("unavailable");
    expect(f.sign).not.toHaveBeenCalled();
  } finally {
    f.release();
    f.owner.dispose();
  }
});

it("sends the labels a named create was given, even if the caller changes them", async () => {
  channelTemplates.save({ name: "Daily", teams: [], agents: [], canvas: "" });
  const f = fixture("kit");
  const labels: string[] = [];
  const creating = f.owner.session.channelCreation.create({
    name: "Release",
    visibility: "private",
    labels,
    template: "Daily",
  });
  // This relay refuses labels, so one that reached the create would reject it.
  labels.push("a");
  try {
    f.release();
    await expect(creating).resolves.toEqual(expect.any(String));
  } finally {
    f.release();
    f.owner.dispose();
    await creating.catch(() => {});
  }
});
