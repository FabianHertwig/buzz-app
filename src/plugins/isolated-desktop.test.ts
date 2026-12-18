import { Context } from "@deepseek-ai/cordis";
import { invoke } from "@tauri-apps/api/core";
import { afterEach, expect, it, vi } from "vitest";
import { provideIsolatedRuntime } from "./isolated-desktop";
import type { IsolatedRuntime } from "./isolated-runtime";
import { PluginRuntime } from "./runtime";

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
  invoke: vi.fn(),
}));
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}
const bytes = (value: string) => new TextEncoder().encode(value);
const root = () => {
  vi.stubGlobal("location", { protocol: "tauri:" });
  const ctx = new Context();
  cleanup.push(() => ctx.fiber.dispose());
  return ctx;
};
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it("leaves the marker absent when the packaged sandbox cannot be proven", async () => {
  const ctx = root();
  vi.mocked(invoke)
    .mockResolvedValueOnce("page")
    .mockResolvedValueOnce("probe")
    .mockRejectedValueOnce(new Error("invalid signature"));
  await provideIsolatedRuntime(ctx);
  expect(ctx.reflect.get("isolatedRuntime")).toBeUndefined();
});

const protocol = "genui.layout.v1";
const source = "function render(s) { return s }";
async function harness() {
  const ctx = root();
  vi.mocked(invoke)
    .mockResolvedValueOnce("page")
    .mockResolvedValueOnce("probe")
    .mockResolvedValueOnce(bytes("42").buffer);
  const services = new Map<string, IsolatedRuntime>();
  const runtime = new PluginRuntime(ctx, async ({ manifest }) => ({
    apply(scope) {
      scope.inject(["isolatedRuntime"], () => {
        const api = scope.reflect.get("isolatedRuntime");
        if (api) services.set(manifest.id, api);
      });
    },
  }));
  cleanup.push(() => runtime.dispose());
  const plugins = ["calendar", "chart"].map((id) => ({
    manifest: { id, name: id, apiVersion: 1 as const },
    revision: "one",
    source: "external" as const,
    enabled: true,
    previous: null,
    reloadable: false,
    error: null,
  }));
  runtime.reconcile(plugins);
  await vi.waitFor(() =>
    expect(plugins.every((p) => runtime.isActive(p.manifest.id, "one"))).toBe(
      true,
    ),
  );
  // Plugin activation and its fallback do not wait for the probe.
  expect(services.size).toBe(0);
  await provideIsolatedRuntime(ctx);
  await vi.waitFor(() => expect(services.size).toBe(2));
  const open = (onLoss: () => void, id = "chart", bundle = bytes(source)) => {
    const api = services.get(id);
    if (!api) throw new Error("missing service");
    return api.open({ protocol, bundle, onLoss });
  };
  return { open, removeChart: () => runtime.reconcile(plugins.slice(0, 1)) };
}

it("snapshots exact UTF-8 bytes and refuses stale work when one owner goes away", async () => {
  const { open, removeChart } = await harness();
  const lost = vi.fn();
  const bundle = bytes(source);
  const chart = open(lost, "chart", bundle);
  bundle.fill(0);
  const calendar = open(lost, "calendar");
  const input = bytes('"月"');
  const pending = deferred<ArrayBuffer>();
  vi.mocked(invoke)
    .mockResolvedValueOnce("job")
    .mockReturnValueOnce(pending.promise);
  const result = chart.render(input);
  const rejected = expect(result).rejects.toThrow();
  input.fill(0);
  await vi.waitFor(() =>
    expect(invoke).toHaveBeenCalledWith(
      "isolated_render",
      expect.any(Uint8Array),
      { headers: { "x-buzz-job": "job" } },
    ),
  );
  const frame = vi.mocked(invoke).mock.calls.at(-1)?.[1] as Uint8Array;
  expect(frame).toEqual(
    new Uint8Array([
      0,
      0,
      0,
      source.length,
      ...bytes(source),
      0,
      0,
      0,
      5,
      ...bytes('"月"'),
    ]),
  );
  vi.mocked(invoke).mockResolvedValueOnce(undefined);
  removeChart();
  await rejected;
  expect(invoke).toHaveBeenCalledWith("isolated_cancel", { id: "job" });
  pending.resolve(bytes("null").buffer);
  expect(() => open(lost)).toThrow();
  vi.mocked(invoke)
    .mockResolvedValueOnce("next")
    .mockResolvedValueOnce(bytes("42").buffer);
  await expect(calendar.render(bytes("0"))).resolves.toEqual(bytes("42"));
  calendar.dispose();
  calendar.dispose();
  expect(lost).toHaveBeenCalledTimes(1);
});

it("cancels a late reservation without sending data after disposal", async () => {
  const { open } = await harness();
  const lost = vi.fn();
  const session = open(lost);
  const reservation = deferred<string>();
  vi.mocked(invoke)
    .mockReturnValueOnce(reservation.promise)
    .mockResolvedValueOnce(undefined);
  const result = session.render(bytes("0"));
  session.dispose();
  await expect(result).rejects.toThrow();
  reservation.resolve("late");
  await vi.waitFor(() =>
    expect(invoke).toHaveBeenLastCalledWith("isolated_cancel", { id: "late" }),
  );
  expect(lost).not.toHaveBeenCalled();
});

it("makes bad frames and overlapping renders terminal", async () => {
  const { open } = await harness();
  const lost = vi.fn();
  const oversized = new Uint8Array(262145);
  expect(() => open(lost, "chart", oversized)).toThrow();
  await expect(open(lost).render(oversized)).rejects.toThrow();
  vi.mocked(invoke)
    .mockResolvedValueOnce("job")
    .mockResolvedValueOnce(bytes("invalid").buffer)
    .mockResolvedValue(undefined);
  await expect(open(lost).render(bytes("{}"))).rejects.toThrow();
  const session = open(lost);
  const ready = deferred<string>();
  vi.mocked(invoke)
    .mockReturnValueOnce(ready.promise)
    .mockResolvedValueOnce("unwanted")
    .mockResolvedValueOnce(bytes("1").buffer);
  const pending = session.render(bytes("{}"));
  await Promise.all([
    expect(session.render(bytes("{}"))).rejects.toThrow(),
    expect(pending).rejects.toThrow(),
  ]);
  ready.resolve("late");
  expect(lost).toHaveBeenCalledTimes(3);
});

it("delivers successive snapshots across a burst and drops the waiting frame on dispose", async () => {
  const { open } = await harness();
  const lost = vi.fn();
  const session = open(lost);
  vi.useFakeTimers();
  try {
    for (const value of ["1", "2"]) {
      vi.mocked(invoke)
        .mockResolvedValueOnce("job")
        .mockResolvedValueOnce(bytes(value).buffer);
      await expect(session.render(bytes(value))).resolves.toEqual(bytes(value));
    }
    // Native capacity is full for the remainder of the rolling second.
    for (let i = 0; i < 20; i++) vi.mocked(invoke).mockResolvedValueOnce(null);
    vi.mocked(invoke)
      .mockResolvedValueOnce("latest")
      .mockResolvedValueOnce(bytes("3").buffer);
    const next = session.render(bytes("3"));
    await vi.advanceTimersByTimeAsync(1000);
    await expect(next).resolves.toEqual(bytes("3"));
    vi.mocked(invoke).mockResolvedValueOnce(null);
    const waiting = session.render(bytes("4"));
    await vi.advanceTimersByTimeAsync(0);
    session.dispose();
    await expect(waiting).rejects.toThrow();
    const calls = vi.mocked(invoke).mock.calls.length;
    await vi.advanceTimersByTimeAsync(2000);
    expect(invoke).toHaveBeenCalledTimes(calls);
    expect(lost).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});
