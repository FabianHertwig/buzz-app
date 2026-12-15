// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import type { FirstGreeting } from "../../features/agents/service";
import { ChatNotStarted } from "../../features/relay/channel-writes";
import type { RelaySession } from "../../features/relay/session";
import { clearView, readView } from "../../shared/view-state";
import { type OwnerWelcome, openOwnerSolo } from "./owner-solo";

afterEach(() => localStorage.clear());

const agent = "b".repeat(64);
const other = "c".repeat(64);
const scope = "https://test.example:viewer";
const welcomed = `bestie-owner-welcome.v2:${agent}`;
const planned = `bestie-first-solo.v1:${agent}`;

/** A community's Solos, shared by every device of the owner. */
function relay() {
  return new Set<string>();
}

function device(
  solos = relay(),
  {
    resumed,
    refused = false,
  }: { resumed?: Promise<void>; refused?: boolean } = {},
) {
  const start = vi.fn((id: string) => ({
    create: "",
    ready: refused
      ? Promise.reject(new ChatNotStarted("exists"))
      : Promise.resolve().then(() => void solos.add(id)),
  }));
  const session = {
    channels: {
      resolve: vi.fn(async () => {}),
      get: (id: string) => (solos.has(id) ? { id } : undefined),
    },
    channelWrites: { start, resumeStart: vi.fn(() => resumed) },
  } as unknown as RelaySession;
  return { session, start, solos };
}

/** A provider that records the first agent's Solo once, as Beekeeper does,
 * and hands its greeting over once: a Solo recorded by a request that stopped
 * before the handoff is greeted on the next request that names it, or none. */
function provider(first = agent) {
  let recorded: string | undefined;
  let greeted = false;
  let handoffs = 0;
  const start = () => {
    if (!greeted) handoffs++;
    greeted = true;
    return { status: "started" as const, agent, solo: recorded as string };
  };
  const greet = vi.fn(
    async ({
      pubkey,
      solo,
    }: Parameters<
      NonNullable<OwnerWelcome["greet"]>
    >[0]): Promise<FirstGreeting> => {
      if (pubkey !== first)
        return {
          status: "existing",
          agent: first,
          ...(recorded ? { solo: recorded } : {}),
        };
      if (recorded)
        return solo && solo !== recorded
          ? { status: "existing", agent, solo: recorded }
          : start();
      if (!solo) return { status: "not-ready", agent };
      recorded = solo;
      return start();
    },
  );
  return {
    greet,
    recorded: () => recorded,
    handoffs: () => handoffs,
    /** As another device that recorded `solo` and stopped before handing over. */
    recordOnly(solo: string) {
      recorded = solo;
    },
  } satisfies OwnerWelcome & Record<string, unknown>;
}

const open = (
  d: ReturnType<typeof device>,
  welcome: OwnerWelcome,
  signal = new AbortController().signal,
) =>
  openOwnerSolo({
    session: d.session,
    scope,
    community: "wss://test.example",
    agent,
    welcome,
    signal,
  });

it("makes the owner's private Solo with the agent, then has the provider greet there", async () => {
  const d = device();
  const welcome = provider();
  const solo = await open(d, welcome);
  expect(solo).toBe(welcome.recorded());
  expect(d.start).toHaveBeenCalledExactlyOnceWith(
    solo,
    "Getting started",
    [agent],
    undefined,
    true,
  );
  expect(welcome.greet).toHaveBeenLastCalledWith(
    expect.objectContaining({ pubkey: agent, solo }),
  );
  expect(readView(scope, welcomed, null)).toBe(solo);
});

it("opens the Solo another device already greeted in, making none of its own", async () => {
  const solos = relay();
  const welcome = provider();
  const first = await open(device(solos), welcome);
  localStorage.clear();

  const second = device(solos);
  await expect(open(second, welcome)).resolves.toBe(first);
  expect(second.start).not.toHaveBeenCalled();
  expect(solos.size).toBe(1);
});

it("adopts the Solo the provider kept when two devices made one at once", async () => {
  const solos = relay();
  const welcome = provider();
  // Both devices ask before either Solo is recorded.
  welcome.greet.mockImplementationOnce(async () => ({
    status: "not-ready",
    agent,
  }));
  const a = await open(device(solos), welcome);
  clearView(scope, welcomed, planned);
  welcome.greet.mockImplementationOnce(async () => ({
    status: "not-ready",
    agent,
  }));

  await expect(open(device(solos), welcome)).resolves.toBe(a);
  expect(welcome.recorded()).toBe(a);
});

it("finishes the greeting in the Solo another device recorded but never handed over", async () => {
  const solos = relay();
  const welcome = provider();
  // Device A made its Solo and recorded it, then stopped before the handoff.
  const other = "77777777-7777-4777-8777-777777777777";
  solos.add(other);
  welcome.greet.mockImplementationOnce(async () => ({
    status: "not-ready",
    agent,
  }));
  welcome.recordOnly(other);
  const d = device(solos);

  await expect(open(d, welcome)).resolves.toBe(other);

  expect(welcome.greet).toHaveBeenLastCalledWith(
    expect.objectContaining({ solo: other }),
  );
  expect(welcome.handoffs()).toBe(1);
  expect(readView(scope, welcomed, null)).toBe(other);
  expect(d.solos.size).toBe(2);
});

it("leaves another device's Solo unsaved when asking there fails, and asks again next time", async () => {
  const solos = relay();
  const welcome = provider();
  const other = "77777777-7777-4777-8777-777777777777";
  solos.add(other);
  welcome.recordOnly(other);
  const greet = welcome.greet.getMockImplementation();
  welcome.greet
    .mockImplementationOnce(async () => ({ status: "not-ready", agent }))
    .mockImplementationOnce(async () => ({
      status: "existing",
      agent,
      solo: other,
    }))
    .mockRejectedValueOnce(new Error("offline"));
  const d = device(solos);

  await expect(open(d, welcome)).rejects.toThrow("offline");
  expect(readView(scope, welcomed, null)).toBeNull();
  expect(welcome.handoffs()).toBe(0);

  if (greet) welcome.greet.mockImplementation(greet);
  await expect(open(d, welcome)).resolves.toBe(other);
  expect(welcome.handoffs()).toBe(1);
});

it("hands over no second greeting for a Solo already greeted on another device", async () => {
  const solos = relay();
  const welcome = provider();
  const first = await open(device(solos), welcome);
  localStorage.clear();
  welcome.greet.mockImplementationOnce(async () => ({
    status: "not-ready",
    agent,
  }));

  await expect(open(device(solos), welcome)).resolves.toBe(first);
  expect(welcome.handoffs()).toBe(1);
});

it("makes one Solo across a retry after a failed greeting", async () => {
  const d = device();
  const welcome = provider();
  welcome.greet
    .mockImplementationOnce(async () => ({ status: "not-ready", agent }))
    .mockRejectedValueOnce(new Error("offline"));
  await expect(open(d, welcome)).rejects.toThrow("offline");
  const solo = await open(d, welcome);
  expect(d.start).toHaveBeenCalledOnce();
  expect(d.start).toHaveBeenCalledWith(
    solo,
    expect.anything(),
    [agent],
    undefined,
    true,
  );
});

it("waits for a create saved before a restart instead of making another", async () => {
  const d = device(relay(), { resumed: Promise.resolve() });
  await expect(open(d, provider())).resolves.toBeDefined();
  expect(d.start).not.toHaveBeenCalled();
});

it("rethrows a refused create when no Solo exists", async () => {
  const d = device(relay(), { refused: true });
  await expect(open(d, provider())).rejects.toBeInstanceOf(ChatNotStarted);
});

it("says so when the provider can't see the Solo as the private two-member chat yet", async () => {
  const d = device();
  const welcome = provider();
  welcome.greet.mockResolvedValue({ status: "not-ready", agent });
  await expect(open(d, welcome)).rejects.toThrow("isn’t ready yet");
  expect(readView(scope, welcomed, null)).toBeNull();
});

it("falls back to the DM when another agent is the owner's first, the owner is not new, or no provider greets", async () => {
  for (const answer of [
    { status: "existing", agent: other },
    { status: "ineligible" },
    { status: "denied", agent },
  ] as const) {
    const d = device();
    const welcome = provider();
    welcome.greet.mockResolvedValue(answer);
    await expect(open(d, welcome)).resolves.toBeUndefined();
    expect(d.start).not.toHaveBeenCalled();
  }
  const d = device();
  await expect(open(d, {})).resolves.toBeUndefined();
  expect(d.start).not.toHaveBeenCalled();
  expect(readView(scope, welcomed, null)).toBeNull();
});

it("shares one run between overlapping callers, and starts a fresh one once the first is cancelled", async () => {
  const d = device();
  const welcome = provider();
  const first = new AbortController();
  const a = open(d, welcome, first.signal);
  const b = open(d, welcome, first.signal);
  expect(b).toBe(a);
  const solo = await a;
  expect(d.start).toHaveBeenCalledOnce();
  first.abort();
  await expect(open(d, welcome)).resolves.toBe(solo);
  expect(d.start).toHaveBeenCalledOnce();
});

it("does not report the Solo as remembered when its receipt can't be saved, and the next try finishes without starting another", async () => {
  const d = device();
  const welcome = provider();
  const set = Storage.prototype.setItem;
  const full = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(function (this: Storage, key, value) {
      if (key.includes("bestie-owner-welcome")) throw new Error("full");
      return set.call(this, key, value);
    });
  await expect(open(d, welcome)).rejects.toThrow("couldn’t be saved");
  expect(readView(scope, welcomed, null)).toBeNull();
  full.mockRestore();
  const solo = await open(d, welcome);
  expect(readView(scope, welcomed, null)).toBe(solo);
  expect(d.start).toHaveBeenCalledOnce();
});
