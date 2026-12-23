// Starting and checking an ACP agent's harness from its confirmed launch.
import { afterEach, describe, expect, it, vi } from "vitest";
import { REQUEST_TIMEOUT_MS } from "../../features/agent-harness/acp/process";
import { flush } from "../goose/goose-testing";
import { fakeHarness } from "./acp-testing";
import { approve, type Config, DEFAULT_CONFIG, UNCONFIRMED } from "./config";
import { readTranscript } from "../../features/agent-harness/acp/transcript";
import { check, HarnessProcess, READY, start } from "./harness";

const confirmed = (value: Partial<Config> = {}) =>
  approve({
    ...DEFAULT_CONFIG,
    preset: "cursor",
    command: "cursor-agent",
    args: ["acp"],
    workspace: "~/work",
    ...value,
  });

afterEach(() => {
  vi.useRealTimers();
});

describe("check", () => {
  it("starts the confirmed command with its args, protected env last, then stops it", async () => {
    const fake = fakeHarness();
    const value = await confirmed({
      args: ["acp", "--model", "x y"],
      env: { FOO: "1" },
    });
    expect(await check(fake.spawn, value)).toBe(READY);
    const [harness] = fake.harnesses;
    expect(harness?.options.cwd).toBe("~/work");
    expect(harness?.options.args).toEqual([
      "cursor-agent",
      "acp",
      "--model",
      "x y",
    ]);
    expect(harness?.options.env).toEqual({
      FOO: "1",
      BUZZ_PRIVATE_KEY: null,
      BUZZ_AUTH_TAG: null,
      BUZZ_RELAY_URL: null,
    });
    // The protected blanks come after the owner's env, so they win.
    expect(Object.keys(harness?.options.env ?? {})).toEqual([
      "FOO",
      "BUZZ_PRIVATE_KEY",
      "BUZZ_AUTH_TAG",
      "BUZZ_RELAY_URL",
    ]);
    expect(harness?.killed).toBe(true);
    // Check opens no session.
    expect(harness?.sent("session/new")).toEqual([]);
  });

  it("names the preset's install hint when the program is missing or can't run", async () => {
    for (const exitCode of [127, 126]) {
      const fake = fakeHarness({ exitCode });
      expect(await check(fake.spawn, await confirmed())).toBe(
        "cursor-agent wasn't found or couldn't run. Install the Cursor CLI: https://cursor.com/cli",
      );
    }
    const fake = fakeHarness({ exitCode: 127 });
    const custom = await confirmed({ preset: "custom", command: "my-acp" });
    expect(await check(fake.spawn, custom)).toBe(
      "my-acp wasn't found or couldn't run. Check it's installed and on your PATH.",
    );
  });

  it.each([
    "Could not start cursor-agent: No such file or directory (os error 2)",
    "Could not start C:\\missing\\cursor-agent: The system cannot find the path specified. (os error 3)",
  ])(
    "names the install hint when the host can't find the program: %s",
    async (message) => {
      const spawn = () => Promise.reject(new Error(message));
      expect(await check(spawn as never, await confirmed())).toBe(
        "cursor-agent wasn't found or couldn't run. Install the Cursor CLI: https://cursor.com/cli",
      );
    },
  );

  const refused = (fake: ReturnType<typeof fakeHarness>) =>
    fake.harnesses.flatMap((h) => h.received).find((m) => m.id === "asked")
      ?.result;

  it("refuses the permission a harness asks for while it is checked", async () => {
    for (const asks of ["initialize", "session/new"]) {
      const fake = fakeHarness({ asks });
      const probe = {
        resolveDirectory: async (path: string) => path,
        onState: () => undefined,
      };
      expect(await check(fake.spawn, await confirmed(), probe)).toBe(READY);
      expect(refused(fake)).toEqual({ outcome: { outcome: "cancelled" } });
    }
  });

  it("refuses the permission a harness asks for while its history is read", async () => {
    const fake = fakeHarness({
      asks: "session/load",
      capabilities: { mcpCapabilities: { http: true }, loadSession: true },
    });
    const stored = await confirmed();
    await readTranscript({
      start: (o) => start(fake.spawn, stored, o),
      cwd: "/work",
      sessionId: "old",
      threadOf: () => undefined,
    });
    expect(refused(fake)).toEqual({ outcome: { outcome: "cancelled" } });
  });

  it("refuses a harness without HTTP MCP", async () => {
    const fake = fakeHarness({
      capabilities: { mcpCapabilities: { http: false } },
    });
    expect(await check(fake.spawn, await confirmed())).toBe(
      "This Cursor cannot reach Buzz tools (no HTTP MCP support)",
    );
    expect(fake.harnesses[0]?.killed).toBe(true);
  });

  it("stops a harness that never answers initialize", async () => {
    const value = await confirmed();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const fake = fakeHarness({ silent: ["initialize"] });
    const checking = check(fake.spawn, value);
    // The approval digest resolves outside the fake clock.
    while (!fake.harnesses[0]?.sent("initialize").length)
      await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    expect(await checking).toBe("Cursor did not answer initialize in 60s");
    expect(fake.harnesses[0]?.killed).toBe(true);
  });

  it("runs nothing once the launch changed after it was confirmed", async () => {
    const value = await confirmed();
    for (const changed of [
      { ...value, command: "other" },
      { ...value, args: ["acp", "--yolo"] },
      { ...value, env: { FOO: "1" } },
      { ...value, workspace: "~/elsewhere" },
    ]) {
      const fake = fakeHarness();
      expect(await check(fake.spawn, changed)).toBe(UNCONFIRMED);
      expect(fake.harnesses).toEqual([]);
    }
  });
});

describe("HarnessProcess", () => {
  it("kills a harness that is still starting when stopped", async () => {
    const fake = fakeHarness({ silent: ["initialize"], holdExit: true });
    const g = { id: 1, launch: await confirmed() };
    const harness = new HarnessProcess(fake.spawn, fake.serve, () => g);
    const starting = harness.get();
    await vi.waitFor(() => expect(fake.harnesses).toHaveLength(1));
    // A session needs it for a turn, so it may make room until stopped.
    const room = fake.harnesses[0]?.options.makeRoom;
    expect(room?.signal.aborted).toBe(false);
    harness.stop();
    await expect(starting).rejects.toThrow("The harness was stopped");
    expect(fake.harnesses[0]?.killed).toBe(true);
    expect(room?.signal.aborted).toBe(true);
  });

  it("starts a generation's own launch again after its harness exits", async () => {
    const fake = fakeHarness();
    const g = { id: 1, launch: await confirmed() };
    const harness = new HarnessProcess(fake.spawn, fake.serve, () => g);
    const first = await harness.get();
    await first.kill();
    await flush();
    await harness.get();
    expect(fake.harnesses).toHaveLength(2);
  });

  it("keeps an old generation's process while held, and stops it on release", async () => {
    const fake = fakeHarness();
    const launch = await confirmed();
    let current = { id: 1, launch };
    const harness = new HarnessProcess(fake.spawn, fake.serve, () => current);
    const old = current;
    await harness.at(old);
    const lease = harness.hold(old);
    current = { id: 2, launch };
    harness.reap();
    await flush();
    expect(fake.harnesses[0]?.killed).toBeFalsy();
    lease.release();
    lease.release();
    await flush();
    expect(fake.harnesses[0]?.killed).toBe(true);
  });

  it("stops only once a reaped and a cancelled-while-starting process have exited", async () => {
    const reaped = fakeHarness({ holdExit: true });
    const cancelled = fakeHarness({ silent: ["initialize"], holdExit: true });
    let spawned = 0;
    const spawn: typeof reaped.spawn = (id, o) =>
      (spawned++ === 0 ? reaped : cancelled).spawn(id, o);
    const launch = await confirmed();
    let current = { id: 1, launch };
    const harness = new HarnessProcess(spawn, reaped.serve, () => current);
    await harness.get();
    current = { id: 2, launch };
    harness.reap();
    const starting = harness.get().catch(() => undefined);
    await vi.waitFor(() => expect(cancelled.harnesses).toHaveLength(1));
    let stopped = false;
    const stopping = harness.stop().then(() => (stopped = true));
    await starting;
    await flush();
    expect(reaped.harnesses[0]?.killed).toBe(true);
    expect(cancelled.harnesses[0]?.killed).toBe(true);
    expect(stopped).toBe(false);
    reaped.harnesses[0]?.exit();
    await flush();
    expect(stopped).toBe(false);
    cancelled.harnesses[0]?.exit();
    await stopping;
  });
});
