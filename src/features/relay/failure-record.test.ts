import { afterEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { ApiCapacity, createApiAdmission } from "./http-admission";
import { createOutbox } from "./outbox";
import { ACTIVE_READS, createRelayReader } from "./reader";
import { scriptedTransport } from "./testing";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it("sends a full lane's refusals to the host in one batch of counts", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("isTauri", true);
  const lane = createApiAdmission();
  const held = () => new Promise<never>(() => {});
  for (let slot = 0; slot < 10 + 128; slot++) void lane.run(held);
  await expect(lane.run(held)).rejects.toBeInstanceOf(ApiCapacity);
  await expect(lane.run(held)).rejects.toBeInstanceOf(ApiCapacity);
  expect(invoke).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(5000);
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(invoke).toHaveBeenCalledWith("relay_failures_record", {
    entries: [
      expect.objectContaining({
        kind: "window-lane",
        outcome: "capacity",
        active: 10,
        queued: 128,
      }),
      expect.objectContaining({ kind: "window-lane", outcome: "capacity" }),
    ],
  });
});

it("keeps nothing outside the desktop host", async () => {
  vi.useFakeTimers();
  const lane = createApiAdmission();
  lane.pause(1000);
  await vi.advanceTimersByTimeAsync(5000);
  expect(invoke).not.toHaveBeenCalled();
});

it("records an outbox that cannot load by its error's class, never its text", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("isTauri", true);
  createOutbox("viewer", {} as never, {
    load: () =>
      Promise.reject(new DOMException("private detail", "UnknownError")),
    save: () => {},
  });
  await vi.advanceTimersByTimeAsync(5000);
  expect(invoke).toHaveBeenCalledWith("relay_failures_record", {
    entries: [
      {
        at: expect.any(Number),
        kind: "outbox",
        outcome: "storage",
        error: "UnknownError",
      },
    ],
  });
});

it("splits a read deadline into its wait for a slot and its time in flight", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("isTauri", true);
  const owner = createRelayReader(
    scriptedTransport("viewer", "relay").transport,
  );
  const reads = [
    owner.reader.read([{ kinds: [9], "#h": ["sent"], limit: 5 }]),
    ...Array.from({ length: ACTIVE_READS }, (_, index) =>
      owner.reader.read([{ kinds: [9], "#h": [`c${index}`], limit: 5 }]),
    ),
    owner.reader.read([{ kinds: [0], search: "private term", limit: 5 }], {
      priority: "background",
    }),
  ].map((read) => read.catch(() => {}));
  await vi.advanceTimersByTimeAsync(15_000);
  await Promise.all(reads);
  owner.dispose();
  const entries = vi
    .mocked(invoke)
    .mock.calls.flatMap(
      ([, args]) => (args as { entries: Record<string, unknown>[] }).entries,
    );
  const deadlines = entries.filter((entry) => entry.outcome === "deadline");
  expect(deadlines).toContainEqual(
    expect.objectContaining({
      kind: "window-read",
      request: "query",
      priority: "foreground",
      waitMs: 0,
      runMs: 10_000,
    }),
  );
  // The queued reads never left the window: all their time was the wait.
  expect(deadlines).toContainEqual(
    expect.objectContaining({
      kind: "window-read",
      request: "search",
      priority: "background",
      waitMs: 10_000,
      runMs: 0,
    }),
  );
  expect(JSON.stringify(entries)).not.toMatch(/private term|"#h"|c0/);
});
