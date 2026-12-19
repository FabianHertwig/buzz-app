import { expect, it, vi } from "vitest";
import type { RelayData } from "../../features/relay/service";
import { createCommunityMembership, canManageMembership } from "./membership";

const relayKey = "f".repeat(64);
const viewer = "a".repeat(64);
const roster = (role: "owner" | "admin" | "member", created_at = 1) => ({
  id: role.padEnd(64, "0"),
  kind: 13534,
  pubkey: relayKey,
  created_at,
  content: "",
  sig: "",
  tags: [["member", viewer, role]],
});

function setup(role: "owner" | "admin" | "member") {
  const listeners = new Set<() => void>();
  let currentRole = role;
  const read = vi.fn(async () => [roster(currentRole)]);
  const live = new Set<
    (batch: { events: ReturnType<typeof roster>[]; replay?: true }) => void
  >();
  const replay = new Set<
    (batch: { events: ReturnType<typeof roster>[]; replay?: true }) => void
  >();
  const ensureProfiles = vi.fn(async () => {});
  const value = {
    status: "ready",
    generation: 1,
    scope: `https://primary.example:${viewer}`,
    viewer,
    session: {
      relayAuthor: relayKey,
      read,
      subscribeLive(
        listener: (batch: {
          events: ReturnType<typeof roster>[];
          replay?: true;
        }) => void,
        options?: { replay?: boolean },
      ) {
        live.add(listener);
        if (options?.replay) replay.add(listener);
        return () => {
          live.delete(listener);
          replay.delete(listener);
        };
      },
      profiles: { ensure: ensureProfiles },
    },
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ relayAuthor: relayKey })),
  );
  const membership = createCommunityMembership({
    snapshot: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as RelayData);
  return {
    membership,
    live,
    replay,
    read,
    ensureProfiles,
    role(next: "owner" | "admin" | "member") {
      currentRole = next;
    },
  };
}

for (const [role, allowed] of [
  ["owner", true],
  ["admin", true],
  ["member", false],
] as const)
  it(`projects ${role} navigation authorization from the verified roster`, async () => {
    const { membership, read, ensureProfiles } = setup(role);
    const changed = new Promise<void>((resolve) => {
      const stop = membership.subscribe(() => {
        if (membership.snapshot().status === "ready") {
          stop();
          resolve();
        }
      });
    });
    const release = membership.ensure();
    await changed;
    release();
    expect(canManageMembership(membership.snapshot())).toBe(allowed);
    expect(ensureProfiles).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledWith(
      [{ kinds: [13534], authors: [relayKey], limit: 1 }],
      expect.objectContaining({ fresh: true }),
    );
    membership.dispose();
    vi.unstubAllGlobals();
  });

it("refreshes verified authorization after demand is released and reacquired", async () => {
  const { membership, read, role } = setup("member");
  const ready = () =>
    new Promise<void>((resolve) => {
      const stop = membership.subscribe(() => {
        if (!membership.snapshot().refreshing) {
          stop();
          resolve();
        }
      });
    });

  let changed = ready();
  const firstRelease = membership.ensure();
  await changed;
  expect(canManageMembership(membership.snapshot())).toBe(false);
  firstRelease();

  role("admin");
  changed = ready();
  const secondRelease = membership.ensure();
  await changed;
  expect(canManageMembership(membership.snapshot())).toBe(true);
  expect(read).toHaveBeenCalledTimes(2);
  secondRelease();
  membership.dispose();
});

it("restores the live listener when reacquired during the initial read", async () => {
  const { membership, live } = setup("member");
  const release = membership.ensure();
  release();
  const releaseAgain = membership.ensure();
  expect(live.size).toBe(1);
  await vi.waitFor(() => expect(membership.snapshot().status).toBe("ready"));
  releaseAgain();
  expect(live.size).toBe(0);
  membership.dispose();
});

it("applies authoritative live rosters without refetching", async () => {
  const { membership, live, read } = setup("member");
  const release = membership.ensure();
  await vi.waitFor(() => expect(membership.snapshot().status).toBe("ready"));
  for (const listener of live)
    listener({ events: [{ ...roster("admin", 3), pubkey: viewer }] });
  expect(membership.snapshot().role).toBe("member");
  for (const listener of live) listener({ events: [roster("admin", 2)] });
  expect(membership.snapshot().role).toBe("admin");
  expect(read).toHaveBeenCalledTimes(1);

  read.mockResolvedValueOnce([]);
  await membership.refresh();
  expect(canManageMembership(membership.snapshot())).toBe(true);
  expect(membership.snapshot().refreshing).toBe(false);

  const remainingMember = "b".repeat(64);
  const removal = {
    ...roster("member", 3),
    tags: [["member", remainingMember, "member"]],
  };
  for (const listener of live) {
    listener({ events: [removal] });
    listener({ events: [roster("admin", 2)] });
  }
  expect(membership.snapshot().members?.map((member) => member.pubkey)).toEqual(
    [remainingMember],
  );
  expect(membership.snapshot().role).toBeUndefined();
  expect(canManageMembership(membership.snapshot())).toBe(false);

  release();
  expect(live.size).toBe(0);
  membership.dispose();
});

it("applies newer roster replay without allowing old reads or replays to restore a grant", async () => {
  const { membership, replay, read } = setup("admin");
  let finishRead: (events: ReturnType<typeof roster>[]) => void = () => {};
  read.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishRead = resolve;
      }),
  );
  const release = membership.ensure();
  for (const listener of replay) {
    listener({ events: [roster("member", 3)] });
    listener({ events: [roster("admin", 2), roster("member", 3)] });
  }
  finishRead([roster("admin")]);
  await Promise.resolve();
  expect(membership.snapshot()).toMatchObject({
    status: "ready",
    role: "member",
    refreshing: false,
  });
  expect(read).toHaveBeenCalledTimes(1);
  release();
  expect(replay.size).toBe(0);
  membership.dispose();
});

it("keeps an explicit refresh pending when a delayed live roster arrives", async () => {
  const { membership, live, read } = setup("owner");
  const release = membership.ensure();
  await vi.waitFor(() => expect(membership.snapshot().role).toBe("owner"));
  let finish!: (events: ReturnType<typeof roster>[]) => void;
  read.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const pending = membership.refresh();
  for (const listener of live) listener({ events: [roster("admin", 2)] });
  expect(membership.snapshot()).toMatchObject({
    role: "admin",
    refreshing: true,
  });
  finish([roster("member", 3)]);
  await pending;
  expect(membership.snapshot()).toMatchObject({
    role: "member",
    refreshing: false,
  });
  release();
  membership.dispose();
});

it.each([
  ["an ordinary read", false],
  ["a refresh", true],
])(
  "retries %s cancelled by an access change as the same read",
  async (_, refresh) => {
    const { membership, read } = setup("owner");
    const release = membership.ensure();
    await vi.waitFor(() => expect(membership.snapshot().role).toBe("owner"));
    const cancelled = () =>
      read.mockRejectedValueOnce(
        new DOMException("Stale relay read", "AbortError"),
      );
    cancelled();
    if (refresh) await membership.refresh();
    else {
      release();
      membership.ensure();
    }
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3));
    const filter = {
      kinds: [13534],
      authors: [relayKey],
      limit: 1,
      ...(refresh ? { consistency: "strong" } : {}),
    };
    for (const call of [2, 3])
      expect(read).toHaveBeenNthCalledWith(call, [filter], expect.anything());
    await vi.waitFor(() =>
      expect(membership.snapshot().refreshing).toBe(false),
    );
    expect(membership.snapshot().error).toBeUndefined();
    membership.dispose();
    vi.unstubAllGlobals();
  },
);

it("marks an explicit refresh that returns no newer roster as unconfirmed until a read succeeds", async () => {
  const { membership, live, read } = setup("owner");
  const release = membership.ensure();
  await vi.waitFor(() => expect(membership.snapshot().role).toBe("owner"));
  const cached = membership.snapshot().members;
  expect(read).toHaveBeenNthCalledWith(
    1,
    [{ kinds: [13534], authors: [relayKey], limit: 1 }],
    expect.anything(),
  );

  for (const response of [[], [roster("admin", 0)]]) {
    read.mockResolvedValueOnce(response);
    await membership.refresh();
    expect(membership.snapshot()).toMatchObject({
      status: "ready",
      members: cached,
      role: "owner",
      refreshing: false,
      error:
        "Could not load members: the relay did not return the current list",
    });
  }

  read.mockResolvedValueOnce([roster("admin", 2)]);
  await membership.refresh();
  expect(read).toHaveBeenLastCalledWith(
    [{ kinds: [13534], authors: [relayKey], limit: 1, consistency: "strong" }],
    expect.anything(),
  );
  expect(membership.snapshot().error).toBeUndefined();
  expect(membership.snapshot().role).toBe("admin");

  read.mockResolvedValueOnce([]);
  const confirming = membership.refresh();
  for (const listener of live) listener({ events: [roster("member", 3)] });
  await confirming;
  expect(membership.snapshot()).toMatchObject({
    role: "member",
    refreshing: false,
  });
  expect(membership.snapshot().error).toBeUndefined();

  // Replayed history, during the refresh or after it, displays a newer roster
  // but confirms nothing; only a live roster or a writer read does.
  let finish!: (events: ReturnType<typeof roster>[]) => void;
  read.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const replayed = membership.refresh();
  for (const listener of live)
    listener({ events: [roster("admin", 4)], replay: true });
  expect(membership.snapshot()).toMatchObject({
    role: "admin",
    refreshing: true,
  });
  finish([]);
  await replayed;
  expect(membership.snapshot()).toMatchObject({
    role: "admin",
    refreshing: false,
    error: "Could not load members: the relay did not return the current list",
  });
  for (const listener of live)
    listener({ events: [roster("owner", 5)], replay: true });
  expect(membership.snapshot()).toMatchObject({
    role: "owner",
    error: "Could not load members: the relay did not return the current list",
  });
  for (const listener of live) listener({ events: [roster("member", 6)] });
  expect(membership.snapshot().role).toBe("member");
  expect(membership.snapshot().error).toBeUndefined();

  release();
  read.mockResolvedValueOnce([]);
  const reacquired = membership.ensure();
  await vi.waitFor(() => expect(membership.snapshot().refreshing).toBe(false));
  expect(membership.snapshot().error).toBeUndefined();
  expect(membership.snapshot().role).toBe("member");
  reacquired();
  membership.dispose();
});

it("keeps a newer roster read when an older replay arrives first", async () => {
  const { membership, replay, read } = setup("member");
  let finishRead: (events: ReturnType<typeof roster>[]) => void = () => {};
  read.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishRead = resolve;
      }),
  );
  const release = membership.ensure();
  for (const listener of replay) listener({ events: [roster("member", 2)] });
  expect(membership.snapshot().role).toBe("member");
  finishRead([roster("admin", 3)]);
  await vi.waitFor(() => expect(membership.snapshot().role).toBe("admin"));
  expect(membership.snapshot().refreshing).toBe(false);
  release();
  membership.dispose();
});
