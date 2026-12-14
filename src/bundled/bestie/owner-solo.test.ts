// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { ChatNotStarted } from "../../features/relay/channel-writes";
import type { RelaySession } from "../../features/relay/session";
import { readView } from "../../shared/view-state";
import { openOwnerSolo } from "./owner-solo";
import type { OwnerWelcome } from "./owner-welcome";

afterEach(() => localStorage.clear());

const agent = "b".repeat(64);
const other = "c".repeat(64);
const solo = "55555555-5555-4555-8555-555555555555";
const scope = "https://test.example:viewer";
const welcomed = `bestie-owner-welcome.v2:${agent}`;

function device({
  listed = false,
  resumed,
  refused = false,
  appearsOnRecheck = false,
}: {
  listed?: boolean;
  resumed?: Promise<void>;
  refused?: boolean;
  appearsOnRecheck?: boolean;
} = {}) {
  let exists = listed;
  let refusedOnce = false;
  const start = vi.fn(() => ({
    create: "",
    ready: refused
      ? Promise.reject(new ChatNotStarted("exists")).finally(() => {
          refusedOnce = true;
        })
      : Promise.resolve().then(() => {
          exists = true;
        }),
  }));
  const session = {
    channels: {
      resolve: vi.fn(async () => {
        if (appearsOnRecheck && refusedOnce) exists = true;
      }),
      get: (id: string) => (exists && id === solo ? { id } : undefined),
    },
    channelWrites: { start, resumeStart: vi.fn(() => resumed) },
  } as unknown as RelaySession;
  return { session, start };
}

function provider(
  reserved: Awaited<ReturnType<NonNullable<OwnerWelcome["reserveSolo"]>>>,
) {
  return {
    claim: vi.fn(),
    reserveSolo: vi.fn(async () => reserved),
    enqueue: vi.fn<OwnerWelcome["enqueue"]>(async ({ pubkey, solo: id }) => ({
      agent: pubkey,
      ...(id ? { solo: id } : {}),
      state: "pending",
    })),
  } satisfies OwnerWelcome;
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

it("starts the reserved Solo with the agent, then has the provider greet there", async () => {
  const d = device();
  const welcome = provider({ agent, solo });
  await expect(open(d, welcome)).resolves.toBe(solo);
  expect(d.start).toHaveBeenCalledExactlyOnceWith(
    solo,
    "Getting started",
    [agent],
    undefined,
    true,
  );
  expect(welcome.enqueue).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ pubkey: agent, solo }),
  );
  expect(readView(scope, welcomed, null)).toBe(solo);
});

it("reopens a Solo that exists already, as a retry or a second device finds it", async () => {
  const d = device({ listed: true });
  const welcome = provider({ agent, solo });
  await expect(open(d, welcome)).resolves.toBe(solo);
  await expect(open(d, welcome)).resolves.toBe(solo);
  expect(d.start).not.toHaveBeenCalled();
  expect(welcome.enqueue).toHaveBeenCalledTimes(2);
});

it("makes one Solo across a retry after a failed start, and across a restart", async () => {
  const d = device();
  const welcome = provider({ agent, solo });
  welcome.enqueue.mockRejectedValueOnce(new Error("offline"));
  await expect(open(d, welcome)).rejects.toThrow("offline");
  await expect(open(d, welcome)).resolves.toBe(solo);
  expect(welcome.reserveSolo).toHaveBeenCalledTimes(2);
  expect(d.start).toHaveBeenCalledOnce();
});

it("waits for a create saved before a restart instead of making another", async () => {
  const d = device({ resumed: Promise.resolve() });
  await expect(open(d, provider({ agent, solo }))).resolves.toBe(solo);
  expect(d.start).not.toHaveBeenCalled();
});

it("accepts the Solo another device made while this create was refused", async () => {
  const d = device({ refused: true, appearsOnRecheck: true });
  await expect(open(d, provider({ agent, solo }))).resolves.toBe(solo);
});

it("rethrows a refused create when no Solo exists", async () => {
  const d = device({ refused: true });
  await expect(open(d, provider({ agent, solo }))).rejects.toBeInstanceOf(
    ChatNotStarted,
  );
});

it("falls back to the DM welcome for a provider without Solos or one naming another agent", async () => {
  for (const reserved of [
    undefined,
    { agent: other, solo },
    { agent },
  ] as const) {
    const d = device();
    const welcome = provider(reserved);
    await expect(open(d, welcome)).resolves.toBeUndefined();
    expect(d.start).not.toHaveBeenCalled();
    expect(welcome.enqueue).not.toHaveBeenCalled();
  }
  const d = device();
  const { reserveSolo: _, ...old } = provider({ agent, solo });
  await expect(open(d, old)).resolves.toBeUndefined();
  expect(d.start).not.toHaveBeenCalled();
  expect(readView(scope, welcomed, null)).toBeNull();
});

it("does not remember a Solo when the provider keeps another claim", async () => {
  const d = device();
  const welcome = provider({ agent, solo });
  welcome.enqueue.mockResolvedValueOnce({
    agent,
    channel: "dm-1",
    state: "pending",
  });
  await expect(open(d, welcome)).resolves.toBeUndefined();
  expect(readView(scope, welcomed, null)).toBeNull();
});

it("shares one run between overlapping callers, and starts a fresh one once the first is cancelled", async () => {
  const d = device();
  const welcome = provider({ agent, solo });
  const first = new AbortController();
  const a = open(d, welcome, first.signal);
  const b = open(d, welcome, first.signal);
  expect(b).toBe(a);
  await a;
  expect(d.start).toHaveBeenCalledOnce();
  first.abort();
  await expect(open(d, welcome)).resolves.toBe(solo);
  expect(d.start).toHaveBeenCalledOnce();
});

it("does not report the Solo as remembered when its receipt can't be saved, and the next try finishes without starting another", async () => {
  const d = device();
  const welcome = provider({ agent, solo });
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
  await expect(open(d, welcome)).resolves.toBe(solo);
  expect(readView(scope, welcomed, null)).toBe(solo);
  expect(d.start).toHaveBeenCalledOnce();
});
