// A desktop reminder's durable handoff when custody moves, its community
// disconnects, or putting back an occurrence that never started keeps failing.
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { echo, setup } from "./service-setup";
import { bot, channel, event } from "./service-testing";
import { fileStore } from "./state";
import { type AgentStore, StaleWrite } from "./store";
import { sharedFiles } from "./test-fakes";
import { attentionWakes } from "./attention-spend";
import type { AttentionValue } from "./attention";
import type { AgentIdentity } from "./native";
import type { ReadFilter, RelayEvent } from "../relay/events";
import { callAttentionTool } from "../../buzz-mcp/attention";

afterEach(() => {
  vi.useRealTimers();
});
afterAll(() => {
  for (const level of ["log", "info", "warn", "error", "debug"] as const)
    vi.spyOn(console, level).mockImplementation(() => {});
});

function gate<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => (resolve = accept));
  return { promise, resolve };
}

const record = `buzz.agent.v1:${bot}`;
const root = "e".repeat(64);
const timer = {
  type: "timer",
  interest_id: "default",
  prompt: "check in",
  enabled: true,
  interval_secs: 60,
  armed_at: 1_000,
  max_occurrences: 10,
  expires_at: null,
} as const;
const watch = {
  type: "event",
  interest_id: "a",
  enabled: true,
  since: 1,
  channels: [channel],
  kinds: [9],
} as const;

/** A disk whose writes `write` may hold or fail first. */
function disk(write?: (value: string | null) => Promise<void> | void) {
  const files = new Map<string, string>();
  const storage = fileStore(
    new Map(),
    async (key, value) => {
      if (key === record) await write?.(value);
      if (value === null) files.delete(key);
      else files.set(key, value);
    },
    undefined,
    async (key) => files.get(key) ?? null,
  );
  return { files, storage };
}

/** `storage`, whose record reads by the app, not by its own saves, run
 * `read` first, which may fail them. */
function reading(storage: AgentStore, read: () => void): AgentStore {
  return {
    ...storage,
    read: async (key) => {
      if (key === record) read();
      return storage.read(key);
    },
  };
}

/** Fails the next `count` record reads once armed, or once armed for after
 * a stale save, after the next save `store` drops as stale: as when the file
 * can't be read just after another copy wrote it. Warnings are silenced. */
function unreadableAfterStale(count: number) {
  let left = 0;
  let armed = false;
  let failed = 0;
  vi.spyOn(console, "warn").mockImplementation(() => {});
  return {
    arm: (now = false) => {
      if (now) left = count;
      else armed = true;
    },
    store: (storage: AgentStore): AgentStore => ({
      ...storage,
      set: (key, value, until) =>
        storage.set(key, value, until).catch((error: unknown) => {
          if (armed && error instanceof StaleWrite) {
            armed = false;
            left = count;
          }
          throw error;
        }),
    }),
    read: () => {
      if (left <= 0) return;
      left--;
      failed++;
      throw new Error("record unreadable");
    },
    failed: () => failed,
  };
}

type Fixture = Awaited<ReturnType<typeof setup>>;

/** Another copy claims the agent, as a heard event makes this copy ask. */
async function takenOver(f: Fixture, id = "e1") {
  const claims = f.native.claim.mock.calls.length;
  f.native.claim.mockResolvedValue(false);
  f.emit({ events: [event(id, { content: id, created_at: 1_061 })] });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(f.native.claim.mock.calls.length).toBeGreaterThan(claims);
}

/** Replaces the agent's runner while its handoff saves, so its turn never
 * starts. */
async function replaced(f: Fixture, identities: AgentIdentity[]) {
  identities[0] = { ...echo, protectionRevision: 1 };
  await f.service.refresh();
}

it.each(["before", "during", "after"] as const)(
  "never starts or rewrites a reminder another copy took over %s its handoff saved",
  async (at) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const lookup = gate();
    const writing = gate();
    const written = gate();
    const turn = gate();
    const { files, storage } = disk(async (value) => {
      if (at === "during" && value?.includes('"delivery":"handing-off"')) {
        writing.resolve();
        await written.promise;
      }
    });
    const f = await setup({
      identities: [echo],
      storage,
      extend: ({ native }) => {
        const query = native.query.getMockImplementation();
        native.query.mockImplementation(async (member, filters) => {
          if (!(filters as ReadFilter[]).some((f) => f.ids?.includes(root)))
            return (await query?.(member, filters)) ?? [];
          if (at === "before") await lookup.promise;
          return [event(root, { tags: [["h", channel]] })] as RelayEvent[];
        });
      },
    });
    try {
      f.run.mockImplementation(async ({ trigger }) => {
        if (trigger.type === "timer") await turn.promise;
      });
      await f.service.save(bot, {
        attentionEnabled: true,
        attention: {
          "watch/tick": { ...timer, channel, root },
          "watch/a": watch,
        } as never,
      });
      await vi.advanceTimersByTimeAsync(60_000);
      if (at === "before") {
        await takenOver(f);
        lookup.resolve();
      } else if (at === "during") {
        await writing.promise;
        await takenOver(f);
        written.resolve();
        await vi.advanceTimersByTimeAsync(0);
      } else {
        await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
        await takenOver(f);
      }
      const theirs = "the other copy's record";
      if (at !== "before") files.set(record, theirs);
      turn.resolve();
      await vi.advanceTimersByTimeAsync(400_000);
      expect(f.run).toHaveBeenCalledTimes(at === "after" ? 1 : 0);
      if (at === "before") expect(files.get(record)).not.toContain("handing");
      else expect(files.get(record)).toBe(theirs);
    } finally {
      lookup.resolve();
      written.resolve();
      turn.resolve();
      await f.ctx.fiber.dispose();
    }
  },
);

it("leaves another copy's record when its community disconnects before a reminder settles", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const turn = gate();
  const { files, storage } = disk();
  const f = await setup({ identities: [echo], storage });
  try {
    f.run.mockImplementation(async ({ trigger }) => {
      if (trigger.type === "timer") await turn.promise;
    });
    await f.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": timer },
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
    f.connect(false);
    await vi.waitFor(() => expect(f.native.release).toHaveBeenCalledWith(bot));
    const theirs = files.get(record)?.replace('"used":1', '"used":5');
    if (!theirs?.includes('"used":5')) throw new Error("Expected a handoff");
    files.set(record, theirs);
    turn.resolve();
    await vi.advanceTimersByTimeAsync(5_000);
    f.connect(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(files.get(record)).toBe(theirs);
    expect(f.run).toHaveBeenCalledOnce();
  } finally {
    turn.resolve();
    await f.ctx.fiber.dispose();
  }
});

it.each(["is saved", "fails"] as const)(
  "lets the agent go only once a reminder's settle that began before its community disconnected %s",
  async (outcome) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const turn = gate();
    const writing = gate();
    const written = gate();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { files, storage } = disk(async (value) => {
      if (
        files.get(record)?.includes("handing-off") &&
        !value?.includes("handing-off")
      ) {
        writing.resolve();
        await written.promise;
        if (outcome === "fails") throw new Error("disk full");
      }
    });
    const f = await setup({ identities: [echo], storage });
    try {
      f.run.mockImplementation(async ({ trigger }) => {
        if (trigger.type === "timer") await turn.promise;
      });
      await f.service.save(bot, {
        attentionEnabled: true,
        attention: { "watch/tick": timer },
      });
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
      turn.resolve();
      await writing.promise;
      f.connect(false);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(f.native.release).not.toHaveBeenCalled();
      written.resolve();
      await vi.waitFor(() =>
        expect(f.native.release).toHaveBeenCalledWith(bot),
      );
      const saved = files.get(record);
      if (outcome === "is saved") {
        expect(saved).toContain('"used":1');
        expect(saved).not.toContain("handing-off");
      } else {
        expect(saved).toContain('"delivery":"handing-off"');
        // Another copy holds it now: this one never writes again.
        files.set(record, "the other copy's record");
        await vi.advanceTimersByTimeAsync(400_000);
        expect(files.get(record)).toBe("the other copy's record");
      }
      expect(f.run).toHaveBeenCalledOnce();
    } finally {
      turn.resolve();
      written.resolve();
      warn.mockRestore();
      await f.ctx.fiber.dispose();
    }
  },
);

it.each(["is put back", "can't be put back"] as const)(
  "lets the agent go once a reminder whose handoff landed as its last community disconnected %s, without starting it",
  async (outcome) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const writing = gate();
    const written = gate();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { files, storage } = disk(async (value) => {
      if (
        value?.includes("handing-off") &&
        !files.get(record)?.includes("handing-off")
      ) {
        writing.resolve();
        await written.promise;
      } else if (
        outcome === "can't be put back" &&
        files.get(record)?.includes("handing-off")
      )
        throw new Error("disk full");
    });
    const f = await setup({ identities: [echo], storage });
    let atRelease: string | undefined;
    f.native.release.mockImplementation(async () => {
      atRelease = files.get(record);
    });
    try {
      await f.service.save(bot, {
        attentionEnabled: true,
        attention: { "watch/tick": timer },
      });
      await vi.advanceTimersByTimeAsync(60_000);
      await writing.promise;
      f.connect(false);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(f.native.release).not.toHaveBeenCalled();
      written.resolve();
      await vi.waitFor(() =>
        expect(f.native.release).toHaveBeenCalledWith(bot),
      );
      expect(f.run).not.toHaveBeenCalled();
      if (outcome === "is put back") {
        expect(JSON.parse(atRelease ?? "{}").timers["watch/tick"]).toEqual({
          armedAt: 1_000,
          nextDue: 1_060,
          used: 0,
        });
        f.connect(true);
        await vi.advanceTimersByTimeAsync(30_000);
        await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
        await vi.advanceTimersByTimeAsync(5_000);
        expect(files.get(record)).not.toContain("handing-off");
        expect(files.get(record)).toContain('"used":1');
      } else {
        expect(atRelease).toContain('"delivery":"handing-off"');
        // Another copy may hold it now: this one never writes it again.
        files.set(record, "the other copy's record");
        await vi.advanceTimersByTimeAsync(400_000);
        expect(files.get(record)).toBe("the other copy's record");
        expect(f.run).not.toHaveBeenCalled();
      }
    } finally {
      written.resolve();
      warn.mockRestore();
      await f.ctx.fiber.dispose();
    }
  },
);

it("settles a reminder when its community disconnects while another community still runs the agent", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const turn = gate();
  const { files, storage } = disk();
  const f = await setup({ storage });
  try {
    await f.service.create({ type: "example/echo", name: "Echo" });
    f.select(f.second.origin);
    await vi.waitFor(() =>
      expect(f.service.joinable().map((agent) => agent.key)).toEqual([bot]),
    );
    await f.service.join(bot);
    f.run.mockImplementation(async ({ trigger }) => {
      if (trigger.type === "timer") await turn.promise;
    });
    await f.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": timer },
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() =>
      expect(
        f.run.mock.calls.filter(([{ trigger }]) => trigger.type === "timer"),
      ).toHaveLength(1),
    );
    expect(files.get(record)).toContain("handing-off");
    f.connect(false);
    turn.resolve();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.native.release).not.toHaveBeenCalled();
    expect(files.get(record)).toContain('"used":1');
    expect(files.get(record)).not.toContain("handing-off");
  } finally {
    turn.resolve();
    await f.ctx.fiber.dispose();
  }
});

/** A reminder whose turn never started, and whose occurrence can't be put
 * back until `recovers` says the disk works again. */
async function unstarted(
  recovers: (failures: number) => boolean,
  attention: Record<string, unknown> = { "watch/tick": timer },
  read?: () => void,
) {
  vi.useFakeTimers({ now: 1_000_000 });
  const identities: AgentIdentity[] = [echo];
  const writing = gate();
  const written = gate();
  let failures = 0;
  const { files, storage } = disk(async (value) => {
    if (value?.includes('"delivery":"handing-off"')) {
      if (failures) return;
      writing.resolve();
      await written.promise;
    } else if (
      files.get(record)?.includes("handing-off") &&
      !recovers(failures)
    ) {
      failures++;
      throw new Error("disk full");
    }
  });
  const f = await setup({
    identities,
    storage: read ? reading(storage, read) : storage,
  });
  await f.service.save(bot, {
    attentionEnabled: true,
    attention: attention as never,
  });
  await vi.advanceTimersByTimeAsync(60_000);
  await writing.promise;
  await replaced(f, identities);
  written.resolve();
  await vi.waitFor(() => expect(failures).toBe(1));
  expect(f.run).not.toHaveBeenCalled();
  return { f, files };
}

it("puts back a reminder that never started once its disk recovers after 400 seconds", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  let until = Number.POSITIVE_INFINITY;
  const { f, files } = await unstarted(() => Date.now() >= until, {
    "watch/tick": { ...timer, max_occurrences: 1 },
  });
  until = Date.now() + 400_000;
  try {
    await vi.advanceTimersByTimeAsync(700_000);
    expect(files.get(record)).not.toContain("handing-off");
    expect(f.service.find(bot)?.timers["watch/tick"]?.delivery).not.toBe(
      "uncertain",
    );
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
  } finally {
    warn.mockRestore();
    await f.ctx.fiber.dispose();
  }
});

it("stops putting back a reminder when the app stops", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  // Each try to put it back writes to the disk, which fails.
  let tries = 0;
  const { f } = await unstarted(() => {
    tries++;
    return false;
  });
  await vi.advanceTimersByTimeAsync(700_000);
  expect(tries).toBeGreaterThan(5);
  try {
    await f.ctx.fiber.dispose();
    const stopped = tries;
    await vi.advanceTimersByTimeAsync(3_000_000);
    expect(tries).toBe(stopped);
  } finally {
    warn.mockRestore();
  }
});

it("starts both occurrences of a twice-run reminder when the next falls due while the first is put back", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  // Putting the first back fails at 0, 5, 15 and 35 seconds; the next falls
  // due at 60 seconds, before the retry at 75.
  const { f, files } = await unstarted((failures) => failures >= 4, {
    "watch/tick": { ...timer, max_occurrences: 2 },
  });
  try {
    await vi.advanceTimersByTimeAsync(200_000);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(2));
    // Both counted, it is spent.
    await vi.waitFor(() =>
      expect(f.service.find(bot)?.attention["watch/tick"]).toBeUndefined(),
    );
    expect(files.get(record)).not.toContain("handing-off");
  } finally {
    warn.mockRestore();
    await f.ctx.fiber.dispose();
  }
});

it.each(["runs", "is cancelled"] as const)(
  "keeps holding a reminder being put back across a prompt edit, and the held occurrence %s once",
  async (outcome) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let failed = 0;
    // Putting the first back fails at 0, 5, 15 and 35 seconds; the prompt is
    // edited then, and the next falls due at 60, before the retry at 75.
    const { f, files } = await unstarted(
      (failures) => {
        if (failures < 4) failed = failures + 1;
        return failures >= 4;
      },
      { "watch/tick": { ...timer, max_occurrences: 2 } },
    );
    try {
      for (let waited = 0; failed < 4 && waited < 60; waited++)
        await vi.advanceTimersByTimeAsync(1_000);
      expect(failed).toBe(4);
      await f.service.save(bot, {
        attention: {
          "watch/tick": { ...timer, max_occurrences: 2, prompt: "edited" },
        } as never,
      });
      const handle = f.plugin.agents.handle(bot);
      if (!handle?.attention) throw new Error("Expected attention");
      const held = () => handle.attention?.wakes({ watch: "tick" }).wakes;
      expect(held()).toEqual([
        expect.objectContaining({ id: "timer/tick@1060", state: "held" }),
      ]);
      if (outcome === "is cancelled")
        handle.attention.cancelWake("timer/tick@1060");
      // The next occurrence falls due at 1120, before the retry at 1136: it
      // waits for the held one, or runs on time once that is cancelled.
      await vi.advanceTimersByTimeAsync(1_125_000 - Date.now());
      const runs = () =>
        f.run.mock.calls.filter(([{ trigger }]) => trigger.type === "timer");
      expect(runs()).toHaveLength(outcome === "runs" ? 0 : 1);
      if (outcome === "runs") expect(held()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(200_000);
      await vi.waitFor(() =>
        expect(runs()).toHaveLength(outcome === "runs" ? 2 : 1),
      );
      await vi.waitFor(() =>
        expect(f.service.find(bot)?.attention["watch/tick"]).toBeUndefined(),
      );
      expect(files.get(record)).not.toContain("handing-off");
    } finally {
      warn.mockRestore();
      await f.ctx.fiber.dispose();
    }
  },
);

it("skips only the occurrence being put back when its wake is cancelled", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  let cancelled = false;
  const { f, files } = await unstarted(() => cancelled, {
    "watch/tick": { ...timer, max_occurrences: 3 },
    "watch/a": watch,
  });
  try {
    f.emit({ events: [event("e1", { content: "e1", created_at: 1_061 })] });
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
    const attention = f.run.mock.calls[0]?.[0].agent.attention;
    if (!attention) throw new Error("Expected a run");
    expect(attention.wakes({ watch: "tick" }).wakes).toEqual([
      expect.objectContaining({ id: "timer/tick@1060", state: "held" }),
    ]);
    attention.cancelWake("timer/tick@1060");
    cancelled = true;
    expect(attention.wakes({ watch: "tick" }).wakes).toEqual([]);
    // Saved as used once its retry comes, before the next one is due.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(files.get(record)).not.toMatch(/handing-off|uncertain/);
    expect(files.get(record)).toContain('"used":1');
    expect(f.service.find(bot)?.timers["watch/tick"]?.delivery).toBeUndefined();
    expect(f.run).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(70_000);
    await vi.waitFor(() =>
      expect(
        f.run.mock.calls.filter(([{ trigger }]) => trigger.type === "timer"),
      ).toHaveLength(1),
    );
    await vi.advanceTimersByTimeAsync(5_000);
    expect(
      f.run.mock.calls.filter(([{ trigger }]) => trigger.type === "timer"),
    ).toHaveLength(1);
    expect(f.service.find(bot)?.timers["watch/tick"]).toMatchObject({
      used: 2,
    });
    expect(files.get(record)).toContain('"used":2');
  } finally {
    warn.mockRestore();
    await f.ctx.fiber.dispose();
  }
});

/** Echo, the agent's harness, with Relay registered beside it to switch to. */
async function switchable(storage: ReturnType<typeof disk>["storage"]) {
  const f = await setup({ identities: [echo], storage });
  const relay = vi.fn(async () => {});
  f.ctx
    .extend({ pluginOwner: Object.freeze({ id: "other", revision: "one" }) })
    .agents.register<{ prompt: string }>({
      id: "relay",
      title: "Relay",
      defaults: () => ({ config: { prompt: "" } }),
      run: relay,
    });
  return { ...f, relay };
}

it.each([
  "preparing",
  "saving",
  "saving, and putting it back fails twice,",
] as const)(
  "gives a reminder to the new harness once when a harness change stops it while %s its handoff",
  async (at) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const lookup = gate();
    const writing = gate();
    const written = gate();
    const saving = at !== "preparing";
    const failing = at === "saving, and putting it back fails twice,";
    let failures = 0;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { files, storage } = disk(async (value) => {
      if (saving && value?.includes('"delivery":"handing-off"')) {
        writing.resolve();
        await written.promise;
      } else if (
        failing &&
        failures < 2 &&
        files.get(record)?.includes("handing-off")
      ) {
        failures++;
        throw new Error("disk full");
      }
    });
    const f = await switchable(storage);
    const query = f.native.query.getMockImplementation();
    f.native.query.mockImplementation(async (member, filters) => {
      if (!(filters as ReadFilter[]).some((f) => f.ids?.includes(root)))
        return (await query?.(member, filters)) ?? [];
      if (at === "preparing") await lookup.promise;
      return [event(root, { tags: [["h", channel]] })] as RelayEvent[];
    });
    try {
      await f.service.save(bot, {
        attentionEnabled: true,
        attention: {
          "watch/tick": { ...timer, max_occurrences: 1, channel, root },
        } as never,
      });
      await vi.advanceTimersByTimeAsync(60_000);
      if (saving) await writing.promise;
      const switching = f.service.retype(bot, "other/relay");
      await vi.advanceTimersByTimeAsync(0);
      lookup.resolve();
      written.resolve();
      await switching;
      expect(f.service.find(bot)?.type).toBe("other/relay");
      await vi.advanceTimersByTimeAsync(400_000);
      expect(f.run).not.toHaveBeenCalled();
      expect(f.relay).toHaveBeenCalledOnce();
      expect(files.get(record)).not.toMatch(/handing-off|uncertain/);
      expect(f.service.find(bot)?.attention["watch/tick"]).toBeUndefined();
      expect(failures).toBe(failing ? 2 : 0);
    } finally {
      lookup.resolve();
      written.resolve();
      warn.mockRestore();
      await f.ctx.fiber.dispose();
    }
  },
);

it("never gives a reminder a harness change stopped mid-delivery to the new harness", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { files, storage } = disk();
  const f = await switchable(storage);
  const signals: AbortSignal[] = [];
  try {
    f.run.mockImplementation(async ({ signal }) => {
      signals.push(signal);
      await new Promise((resolve) =>
        signal.addEventListener("abort", resolve, { once: true }),
      );
    });
    await f.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": { ...timer, max_occurrences: 1 } },
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
    expect(files.get(record)).toContain("handing-off");
    await f.service.retype(bot, "other/relay");
    expect(signals.map((signal) => signal.aborted)).toEqual([true]);
    await vi.advanceTimersByTimeAsync(400_000);
    expect(f.relay).not.toHaveBeenCalled();
    expect(f.run).toHaveBeenCalledOnce();
    expect(files.get(record)).toContain('"used":1');
    expect(files.get(record)).not.toContain("handing-off");
    expect(f.service.find(bot)?.timers["watch/tick"]?.delivery).toBe(
      "uncertain",
    );
    expect(f.service.snapshot().interrupted).toEqual([]);
  } finally {
    await f.ctx.fiber.dispose();
  }
});

it.each(["completed", "left uncertain"] as const)(
  "never replays a reminder another copy %s when this copy holds the agent again",
  async (outcome) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const { disk: shared, open } = sharedFiles();
    const turn = gate();
    const first = await setup({ identities: [echo], storage: open() });
    first.run.mockImplementation(async ({ trigger }) => {
      if (trigger.type === "timer" && outcome === "left uncertain")
        await turn.promise;
    });
    await first.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": timer },
    });
    const second = await setup({
      identities: [echo],
      storage: open(),
      extend: ({ native }) => native.claim.mockResolvedValue(false),
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(first.run).toHaveBeenCalledOnce());
      if (outcome === "completed")
        await vi.waitFor(() =>
          expect(shared.get(record)).not.toContain("handing-off"),
        );
      first.native.claim.mockResolvedValue(false);
      second.native.claim.mockResolvedValue(true);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(second.run).not.toHaveBeenCalled();
      expect(second.service.find(bot)?.timers["watch/tick"]).toMatchObject({
        used: 1,
        ...(outcome === "left uncertain" ? { delivery: "uncertain" } : {}),
      });
      // The next occurrence is this copy's to run.
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(second.run).toHaveBeenCalledOnce());
      expect(first.run).toHaveBeenCalledOnce();
    } finally {
      turn.resolve();
      await first.ctx.fiber.dispose();
      await second.ctx.fiber.dispose();
    }
  },
);

it.each(["completed and removed", "removed", "turned off", "rearmed"] as const)(
  "takes a reminder another copy %s once this copy holds the agent again, never running its old schedule",
  async (change) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const { disk: shared, open } = sharedFiles();
    const once = { ...timer, max_occurrences: 1 };
    const first = await setup({ identities: [echo], storage: open() });
    await first.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": once },
    });
    const second = await setup({
      identities: [echo],
      storage: open(),
      extend: ({ native }) => native.claim.mockResolvedValue(false),
    });
    try {
      if (change === "completed and removed") {
        await vi.advanceTimersByTimeAsync(60_000);
        await vi.waitFor(() => expect(first.run).toHaveBeenCalledOnce());
      } else
        await first.service.save(bot, {
          attention: {
            "watch/tick":
              change === "removed"
                ? null
                : change === "turned off"
                  ? { ...once, enabled: false }
                  : { ...once, armed_at: 1_200 },
          } as never,
        });
      await vi.waitFor(() =>
        expect(shared.get(record)).not.toContain("handing-off"),
      );
      const saved = shared.get(record);
      first.native.claim.mockResolvedValue(false);
      second.native.claim.mockResolvedValue(true);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(second.run).not.toHaveBeenCalled();
      expect(shared.get(record)).toBe(saved);
      const wakes = () =>
        second.plugin.agents.handle(bot)?.attention?.wakes({ watch: "tick" })
          .wakes;
      expect(wakes()).toEqual([]);
      // A rearmed one's first occurrence falls due at 1260, and runs once.
      await vi.advanceTimersByTimeAsync(140_000);
      if (change === "rearmed") {
        await vi.waitFor(() => expect(second.run).toHaveBeenCalledOnce());
        expect(second.run.mock.calls[0]?.[0].trigger).toMatchObject({
          type: "timer",
          timer: { armed_at: 1_200 },
        });
        await vi.advanceTimersByTimeAsync(120_000);
        expect(second.run).toHaveBeenCalledOnce();
      } else {
        expect(second.run).not.toHaveBeenCalled();
        expect(shared.get(record)).toBe(saved);
      }
      expect(first.run).toHaveBeenCalledTimes(
        change === "completed and removed" ? 1 : 0,
      );
    } finally {
      await first.ctx.fiber.dispose();
      await second.ctx.fiber.dispose();
    }
  },
);

it("backs off instead of running a reminder while the saved record can't be read, then runs only the next occurrence", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { disk: shared, open } = sharedFiles();
  const first = await setup({ identities: [echo], storage: open() });
  await first.service.save(bot, {
    attentionEnabled: true,
    attention: { "watch/tick": timer },
  });
  const store = open();
  let unreadable = true;
  let failures = 0;
  const second = await setup({
    identities: [echo],
    storage: {
      ...store,
      read: async (key) => {
        if (key === record && unreadable && Date.now() >= 1_060_000) {
          failures++;
          throw new Error("unreadable");
        }
        return store.read(key);
      },
    },
    extend: ({ native }) => native.claim.mockResolvedValue(false),
  });
  try {
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(first.run).toHaveBeenCalledOnce());
    await vi.waitFor(() =>
      expect(shared.get(record)).not.toContain("handing-off"),
    );
    first.native.claim.mockResolvedValue(false);
    second.native.claim.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(failures).toBeGreaterThan(1);
    expect(second.run).not.toHaveBeenCalled();
    unreadable = false;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(second.run).not.toHaveBeenCalled();
    expect(second.service.find(bot)?.timers["watch/tick"]).toMatchObject({
      used: 1,
    });
    // The next occurrence, due at 1120, is this copy's to run.
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(second.run).toHaveBeenCalledOnce());
    expect(first.run).toHaveBeenCalledOnce();
  } finally {
    await first.ctx.fiber.dispose();
    await second.ctx.fiber.dispose();
  }
});

it.each([
  "its paused Interest",
  "a new paused Interest",
  "a new active Interest",
] as const)(
  "takes a reminder another copy rearmed under %s once this copy holds the agent again",
  async (parent) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const { disk: shared, open } = sharedFiles();
    const once = { ...timer, max_occurrences: 1 };
    const first = await setup({ identities: [echo], storage: open() });
    await first.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": once },
    });
    const second = await setup({
      identities: [echo],
      storage: open(),
      extend: ({ native }) => native.claim.mockResolvedValue(false),
    });
    try {
      const id = parent === "its paused Interest" ? "default" : "later";
      const paused = parent !== "a new active Interest";
      await first.service.save(bot, {
        attention: {
          [`interest/${id}`]: {
            type: "interest",
            instructions: "Only while it runs.",
            paused,
          },
          "watch/tick": { ...once, interest_id: id, armed_at: 1_200 },
        } as never,
      });
      const saved = shared.get(record);
      first.native.claim.mockResolvedValue(false);
      second.native.claim.mockResolvedValue(true);
      // Its first occurrence falls due at 1260.
      await vi.advanceTimersByTimeAsync(300_000);
      expect(first.run).not.toHaveBeenCalled();
      if (paused) {
        expect(second.run).not.toHaveBeenCalled();
        expect(shared.get(record)).toBe(saved);
      } else {
        await vi.waitFor(() => expect(second.run).toHaveBeenCalledOnce());
        expect(second.run.mock.calls[0]?.[0].trigger).toMatchObject({
          type: "timer",
          timer: { armed_at: 1_200, interest_id: id },
          interest: { instructions: "Only while it runs." },
        });
      }
    } finally {
      await first.ctx.fiber.dispose();
      await second.ctx.fiber.dispose();
    }
  },
);

it.each([
  ["handoff", "noticed"],
  ["handoff", "unnoticed"],
  ["settle", "noticed"],
  ["settle", "unnoticed"],
] as const)(
  "drops a reminder's %s save still waiting behind another write once another copy takes the agent over, %s",
  async (stage, takeover) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const turn = gate();
    const stalled = gate();
    const unstall = gate();
    const files = new Map<string, string>();
    const storage = fileStore(
      new Map(),
      async (key, value) => {
        if (key === "other") {
          stalled.resolve();
          await unstall.promise;
        }
        if (value === null) files.delete(key);
        else files.set(key, value);
      },
      undefined,
      async (key) => files.get(key) ?? null,
    );
    const f = await setup({ identities: [echo], storage });
    let stall: Promise<void> | undefined;
    try {
      f.run.mockImplementation(async ({ trigger }) => {
        if (trigger.type === "timer") await turn.promise;
      });
      await f.service.save(bot, {
        attentionEnabled: true,
        attention: { "watch/tick": timer, "watch/a": watch } as never,
      });
      if (stage === "handoff") {
        stall = storage.set("other", "held");
        await stalled.promise;
        await vi.advanceTimersByTimeAsync(60_000);
        expect(storage.get(record)).toContain("handing-off");
      } else {
        await vi.advanceTimersByTimeAsync(60_000);
        await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
        stall = storage.set("other", "held");
        await stalled.promise;
        turn.resolve();
        await vi.waitFor(() =>
          expect(storage.get(record)).not.toContain("handing-off"),
        );
      }
      // Queued, not saved: the file still holds what it did.
      expect(files.get(record)?.includes("handing-off")).toBe(
        stage === "settle",
      );
      // Noticed, this copy is told another holds it; unnoticed, as when the
      // packaged app takes custody, only the saved record shows it.
      if (takeover === "noticed") await takenOver(f);
      // The copy that holds it now ran the occurrence and saved its record.
      const theirs = JSON.parse(files.get(record) ?? "{}");
      theirs.timers = {
        "watch/tick": {
          armedAt: 1_000,
          used: stage === "handoff" ? 1 : 2,
          nextDue: stage === "handoff" ? 1_120 : 1_180,
        },
      };
      files.set(record, JSON.stringify(theirs));
      const saved = files.get(record);
      unstall.resolve();
      await stall;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(files.get(record)).toBe(saved);
      expect(f.run).toHaveBeenCalledTimes(stage === "handoff" ? 0 : 1);
      // Reopened from the file, it runs nothing before the next occurrence.
      const reopened = await setup({
        identities: [echo],
        storage: fileStore(
          new Map(files),
          async (key, value) => {
            if (value === null) files.delete(key);
            else files.set(key, value);
          },
          undefined,
          async (key) => files.get(key) ?? null,
        ),
      });
      try {
        await vi.advanceTimersByTimeAsync(
          (stage === "handoff" ? 1_115_000 : 1_175_000) - Date.now(),
        );
        expect(
          reopened.run.mock.calls.filter(
            ([{ trigger }]) => trigger.type === "timer",
          ),
        ).toEqual([]);
      } finally {
        await reopened.ctx.fiber.dispose();
      }
    } finally {
      unstall.resolve();
      turn.resolve();
      await f.ctx.fiber.dispose();
    }
  },
);

it("runs a reminder whose Interest was never saved", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { storage } = disk();
  const f = await setup({ identities: [echo], storage });
  try {
    await f.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": { ...timer, interest_id: "solo" } } as never,
    });
    expect(f.service.find(bot)?.attention["interest/solo"]).toBeUndefined();
    await vi.advanceTimersByTimeAsync(65_000);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
    expect(f.service.find(bot)?.attention["watch/tick"]).toBeDefined();
  } finally {
    await f.ctx.fiber.dispose();
  }
});

it("puts back an unstarted reminder after this copy pauses its Interest", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  let recovered = false;
  const { f, files } = await unstarted(() => recovered);
  try {
    recovered = true;
    await f.service.save(bot, {
      attention: {
        "interest/default": {
          type: "interest",
          instructions: "Be brief.",
          paused: true,
        },
      } as never,
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(files.get(record)).not.toContain("handing-off");
    expect(f.service.find(bot)?.timers["watch/tick"]).toMatchObject({
      used: 0,
    });
    expect(f.run).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
    await f.ctx.fiber.dispose();
  }
});

it.each([
  ["rearmed", 0],
  ["rearmed", 3],
  ["rearmed and saved by a restarted copy", 0],
  ["given an earlier deadline", 0],
  ["given an earlier deadline", 3],
  ["put back", 0],
] as const)(
  "keeps a reminder another copy %s while this copy's save waited behind another write, with the record then unreadable %i times",
  async (change, unreadable) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const reads = unreadableAfterStale(unreadable);
    const turn = gate();
    const stalled = gate();
    const unstall = gate();
    const files = new Map<string, string>();
    const writes: string[] = [];
    const storage = fileStore(
      new Map(),
      async (key, value) => {
        if (key === record && value) writes.push(value);
        if (key === "other") {
          stalled.resolve();
          await unstall.promise;
        }
        if (value === null) files.delete(key);
        else files.set(key, value);
      },
      undefined,
      async (key) => files.get(key) ?? null,
    );
    const f = await setup({
      identities: [echo],
      storage: reading(reads.store(storage), reads.read),
    });
    let stall: Promise<void> | undefined;
    try {
      f.run.mockImplementation(async ({ trigger }) => {
        if (trigger.type === "timer") await turn.promise;
      });
      const rearm = change.startsWith("rearmed");
      const once = { ...timer, max_occurrences: rearm ? 1 : 10 };
      await f.service.save(bot, {
        attentionEnabled: true,
        attention: { "watch/tick": once },
      });
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
      stall = storage.set("other", "held");
      await stalled.promise;
      turn.resolve();
      await vi.advanceTimersByTimeAsync(1_000);
      // Unnoticed, another copy saved its change meanwhile.
      const theirs = JSON.parse(files.get(record) ?? "{}");
      if (rearm) {
        theirs.attention["watch/tick"].value.armed_at = 1_200;
        // A copy that restarted since saves a rearm's fresh count.
        theirs.timers =
          change === "rearmed"
            ? {}
            : { "watch/tick": { armedAt: 1_200, used: 0, nextDue: 1_260 } };
      } else if (change === "given an earlier deadline") {
        theirs.attention["watch/tick"].value.interval_secs = 40;
        theirs.timers = {
          "watch/tick": { armedAt: 1_000, used: 1, nextDue: 1_100 },
        };
      } else
        theirs.timers = {
          "watch/tick": { armedAt: 1_000, used: 0, nextDue: 1_060 },
        };
      files.set(record, JSON.stringify(theirs));
      const after = writes.length;
      reads.arm();
      unstall.resolve();
      await stall;
      await vi.advanceTimersByTimeAsync(1_000);
      // This copy's settle never lands over their change; it runs on from it.
      const [next] = writes.slice(after);
      if (next && rearm)
        expect(JSON.parse(next).attention["watch/tick"].value.armed_at).toBe(
          1_200,
        );
      else if (next && change === "given an earlier deadline")
        expect(
          JSON.parse(next).attention["watch/tick"].value.interval_secs,
        ).toBe(40);
      // Their put-back occurrence is due, so this copy hands it off again.
      else if (next) expect(next).toContain('"delivery":"handing-off"');
      // This copy still holds the agent, so it runs their occurrence once,
      // when it falls due, without a restart.
      const due = {
        rearmed: 1_260,
        "rearmed and saved by a restarted copy": 1_260,
        "given an earlier deadline": 1_100,
        "put back": 1_060,
      }[change];
      // Unreadable, it backs off 5, 10 then 20 s, still before 1100.
      await vi.advanceTimersByTimeAsync(
        Math.max(0, due * 1000 - Date.now()) + 5_000,
      );
      expect(reads.failed()).toBe(unreadable);
      expect(f.run).toHaveBeenCalledTimes(2);
      const saved = JSON.parse(files.get(record) ?? "{}");
      // A spent one-time reminder is removed once it runs.
      if (rearm) expect(saved.attention["watch/tick"]).toBeUndefined();
      else
        expect(saved.timers["watch/tick"]).toMatchObject({
          used: change === "given an earlier deadline" ? 2 : 1,
        });
    } finally {
      vi.mocked(console.warn).mockRestore();
      unstall.resolve();
      turn.resolve();
      await f.ctx.fiber.dispose();
    }
  },
);

it("keeps another copy's disable of a second reminder saved while the first ran, through its next wake", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { disk: shared, open } = sharedFiles();
  const turn = gate();
  const first = await setup({ identities: [echo], storage: open() });
  const saved = () => JSON.parse(shared.get(record) ?? "{}");
  const slugs = () =>
    first.run.mock.calls.map(([{ trigger }]) =>
      trigger.type === "timer" ? trigger.slug : trigger.type,
    );
  try {
    first.run.mockImplementation(async ({ trigger }) => {
      if (trigger.type === "timer") await turn.promise;
    });
    await first.service.save(bot, {
      attentionEnabled: true,
      attention: {
        "watch/a": timer,
        "watch/b": { ...timer, interval_secs: 90 },
      } as never,
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(first.run).toHaveBeenCalledOnce());
    // The other copy, reading the file fresh, turns B off.
    const theirs = saved();
    theirs.attention["watch/b"].value.enabled = false;
    shared.set(record, JSON.stringify(theirs));
    turn.resolve();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(saved().attention["watch/b"].value.enabled).toBe(false);
    expect(saved().timers["watch/a"]).toEqual({
      armedAt: 1_000,
      nextDue: 1_120,
      used: 1,
    });
    expect(first.service.find(bot)?.attention["watch/b"]?.value).toMatchObject({
      enabled: false,
    });
    // A wakes again, saving its history with the rest of the record.
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(first.run).toHaveBeenCalledTimes(2));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(slugs()).toEqual(["watch/a", "watch/a"]);
    expect(saved().attention["watch/b"].value.enabled).toBe(false);
    expect(saved().timers["watch/a"]).toEqual({
      armedAt: 1_000,
      nextDue: 1_180,
      used: 2,
    });
  } finally {
    turn.resolve();
    await first.ctx.fiber.dispose();
  }
  const reopened = await setup({ identities: [echo], storage: open() });
  try {
    expect(
      reopened.service.find(bot)?.attention["watch/b"]?.value,
    ).toMatchObject({ enabled: false });
    expect(reopened.service.find(bot)?.timers["watch/a"]).toEqual({
      armedAt: 1_000,
      nextDue: 1_180,
      used: 2,
    });
  } finally {
    await reopened.ctx.fiber.dispose();
  }
});

it.each([
  "puts back an unstarted reminder",
  "settles a delivered reminder",
] as const)(
  "%s after this copy pauses then resumes its Interest",
  async (outcome) => {
    const resume = async (f: Fixture) => {
      for (const paused of [true, false])
        await f.service.save(bot, {
          attention: {
            "interest/default": {
              type: "interest",
              instructions: "Be brief.",
              paused,
            },
          } as never,
        });
    };
    if (outcome === "puts back an unstarted reminder") {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      let recovered = false;
      const { f, files } = await unstarted(() => recovered);
      try {
        recovered = true;
        await resume(f);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(files.get(record)).not.toContain("handing-off");
        await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
      } finally {
        warn.mockRestore();
        await f.ctx.fiber.dispose();
      }
      return;
    }
    vi.useFakeTimers({ now: 1_000_000 });
    const turn = gate();
    const { files, storage } = disk();
    const f = await setup({ identities: [echo], storage });
    try {
      f.run.mockImplementation(async ({ trigger }) => {
        if (trigger.type === "timer") await turn.promise;
      });
      await f.service.save(bot, {
        attentionEnabled: true,
        attention: { "watch/tick": timer },
      });
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
      await resume(f);
      turn.resolve();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(files.get(record)).not.toContain("handing-off");
      expect(files.get(record)).toContain('"used":1');
      expect(
        f.service.find(bot)?.timers["watch/tick"]?.delivery,
      ).toBeUndefined();
    } finally {
      turn.resolve();
      await f.ctx.fiber.dispose();
    }
  },
);

it("keeps another reminder's handoff as saved when one running beside it settles", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const a = gate();
  const b = gate();
  const { files, storage } = disk();
  const f = await setup({ identities: [echo], storage });
  try {
    f.run.mockImplementation(async ({ trigger }) => {
      if (trigger.type === "timer")
        await (trigger.slug === "watch/a" ? a : b).promise;
    });
    await f.service.save(bot, {
      attentionEnabled: true,
      attention: {
        "interest/other": { type: "interest", instructions: "Also." },
        "watch/a": timer,
        "watch/b": { ...timer, interest_id: "other" },
      } as never,
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(2));
    const timers = () => JSON.parse(files.get(record) ?? "{}").timers;
    expect(timers()["watch/b"].delivery).toBe("handing-off");
    a.resolve();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(timers()["watch/a"].delivery).toBeUndefined();
    expect(timers()["watch/b"]).toMatchObject({
      used: 1,
      delivery: "handing-off",
    });
    b.resolve();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(timers()["watch/b"]).toEqual({
      armedAt: 1_000,
      nextDue: 1_120,
      used: 1,
    });
  } finally {
    a.resolve();
    b.resolve();
    await f.ctx.fiber.dispose();
  }
});

it("keeps a reminder running beside one that settles onto another copy's edit settling as its own", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { disk: shared, open } = sharedFiles();
  const a = gate();
  const c = gate();
  const f = await setup({ identities: [echo], storage: open() });
  const saved = () => JSON.parse(shared.get(record) ?? "{}");
  try {
    f.run.mockImplementation(async ({ trigger }) => {
      if (trigger.type === "timer")
        await (trigger.slug === "watch/a" ? a : c).promise;
    });
    await f.service.save(bot, {
      attentionEnabled: true,
      attention: {
        "interest/other": { type: "interest", instructions: "Also." },
        "watch/a": timer,
        "watch/b": { ...timer, interval_secs: 3_600 },
        "watch/c": { ...timer, interest_id: "other" },
      } as never,
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(2));
    const theirs = saved();
    theirs.attention["watch/b"].value.enabled = false;
    shared.set(record, JSON.stringify(theirs));
    a.resolve();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.service.find(bot)?.attention["watch/b"]?.value).toMatchObject({
      enabled: false,
    });
    expect(f.service.find(bot)?.timers["watch/c"]?.delivery).toBe(
      "handing-off",
    );
    c.resolve();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(saved().attention["watch/b"].value.enabled).toBe(false);
    expect(saved().timers["watch/c"]).toEqual({
      armedAt: 1_000,
      nextDue: 1_120,
      used: 1,
    });
    expect(f.service.find(bot)?.timers["watch/c"]?.delivery).toBeUndefined();
  } finally {
    a.resolve();
    c.resolve();
    await f.ctx.fiber.dispose();
  }
});

it.each([
  ["its Interest paused", "resumes it with new instructions"],
  ["turned off", "rearms it"],
  ["its Interest paused", "resumes it while its record can't be read"],
] as const)(
  "runs a reminder this copy took as saved with %s once another copy that %s gives the agent back",
  async (off, on) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const { disk: shared, open } = sharedFiles();
    const paused = off === "its Interest paused";
    let unreadable = false;
    let failures = 0;
    const store = open();
    const b = await setup({
      identities: [echo],
      storage: {
        ...store,
        read: async (key) => {
          if (key === record && unreadable) {
            failures++;
            throw new Error("unreadable");
          }
          return store.read(key);
        },
      },
    });
    await b.service.save(bot, {
      attentionEnabled: true,
      attention: {
        "interest/default": { type: "interest", instructions: "v1" },
        "watch/tick": timer,
      } as never,
    });
    const a = await setup({
      identities: [echo],
      storage: open(),
      extend: ({ native }) => native.claim.mockResolvedValue(false),
    });
    const bRuns = () =>
      b.run.mock.calls.filter(([{ trigger }]) => trigger.type === "timer");
    const hold = async (holder: Fixture, other: Fixture) => {
      other.native.claim.mockResolvedValue(false);
      holder.native.claim.mockResolvedValue(true);
      await vi.advanceTimersByTimeAsync(3_000);
    };
    const turn = (back: boolean) =>
      (paused
        ? {
            "interest/default": {
              type: "interest",
              instructions: back ? "v2" : "v1",
              paused: !back,
            },
          }
        : {
            "watch/tick": back
              ? { ...timer, armed_at: 1_090 }
              : { ...timer, enabled: false },
          }) as never;
    try {
      await vi.advanceTimersByTimeAsync(5_000);
      await hold(a, b);
      await a.service.save(bot, { attention: turn(false) });
      await hold(b, a);
      // Due at 1060, this copy finds it off as saved and takes it so.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(bRuns()).toHaveLength(0);
      const shown = b.service.find(bot)?.attention;
      if (paused)
        expect(shown?.["interest/default"]?.value).toMatchObject({
          paused: true,
        });
      else
        expect(shown?.["watch/tick"]?.value).toMatchObject({ enabled: false });
      await hold(a, b);
      await a.service.save(bot, { attention: turn(true) });
      await vi.advanceTimersByTimeAsync(1_000);
      unreadable = on === "resumes it while its record can't be read";
      await hold(b, a);
      const due = JSON.parse(shared.get(record) ?? "{}").timers["watch/tick"];
      expect(due.nextDue).toBeGreaterThan(Date.now() / 1000);
      if (unreadable) {
        // Read again with backoff, still before the occurrence falls due.
        await vi.advanceTimersByTimeAsync(20_000);
        expect(failures).toBeGreaterThan(0);
        expect(bRuns()).toHaveLength(0);
        unreadable = false;
      }
      await vi.advanceTimersByTimeAsync(
        Math.max(0, due.nextDue * 1000 - Date.now()) + 10_000,
      );
      expect(bRuns()).toHaveLength(1);
      if (paused)
        expect(
          b.service.find(bot)?.attention["interest/default"]?.value,
        ).toEqual({ type: "interest", instructions: "v2" });
      expect(b.service.find(bot)?.timers["watch/tick"]).toMatchObject({
        armedAt: due.armedAt,
        used: due.used + 1,
      });
    } finally {
      await a.ctx.fiber.dispose();
      await b.ctx.fiber.dispose();
    }
  },
);

it.each(["turned off", "kept on", "left off"] as const)(
  "runs a second reminder another copy %s while the first ran once a third copy rearms it and gives the agent back",
  async (edit) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const { disk: shared, open } = sharedFiles();
    const turn = gate();
    const first = await setup({ identities: [echo], storage: open() });
    const saved = () => JSON.parse(shared.get(record) ?? "{}");
    const slugs = () =>
      first.run.mock.calls.map(([{ trigger }]) =>
        trigger.type === "timer" ? trigger.slug : trigger.type,
      );
    const enabled = edit === "kept on";
    try {
      first.run.mockImplementation(async ({ trigger }) => {
        if (trigger.type === "timer") await turn.promise;
      });
      await first.service.save(bot, {
        attentionEnabled: true,
        attention: {
          "watch/a": { ...timer, interval_secs: 180, armed_at: 880 },
          "watch/b": { ...timer, interval_secs: 90 },
        } as never,
      });
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(first.run).toHaveBeenCalledOnce());
      const editor = await setup({
        identities: [echo],
        storage: open(),
        extend: ({ native }) => native.claim.mockResolvedValue(false),
      });
      try {
        await editor.service.save(bot, {
          attention: {
            "watch/b": { ...timer, interval_secs: 90, enabled },
          } as never,
        });
      } finally {
        await editor.ctx.fiber.dispose();
      }
      // A settles onto the edit and keeps it.
      turn.resolve();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(
        first.service.find(bot)?.attention["watch/b"]?.value,
      ).toMatchObject({ enabled });
      const other = await setup({
        identities: [echo],
        storage: open(),
        extend: ({ native }) => native.claim.mockResolvedValue(false),
      });
      try {
        const hold = async (holder: Fixture, previous: Fixture) => {
          const asked = [previous, holder].map(
            ({ native }) => native.claim.mock.calls.length,
          );
          previous.native.claim.mockResolvedValue(false);
          holder.native.claim.mockResolvedValue(true);
          await vi.advanceTimersByTimeAsync(15_000);
          expect(previous.native.claim.mock.calls.length).toBeGreaterThan(
            asked[0] ?? 0,
          );
          expect(holder.native.claim.mock.calls.length).toBeGreaterThan(
            asked[1] ?? 0,
          );
        };
        await hold(other, first);
        if (edit !== "left off")
          await other.service.save(bot, {
            attention: {
              "watch/b": { ...timer, interval_secs: 90, armed_at: 1_090 },
            } as never,
          });
        await vi.advanceTimersByTimeAsync(1_000);
        await hold(first, other);
        const due = saved().timers["watch/b"];
        await vi.advanceTimersByTimeAsync(
          Math.max(0, (due?.nextDue ?? 0) * 1000 - Date.now()) + 10_000,
        );
        expect(other.run).not.toHaveBeenCalled();
        if (edit === "left off") {
          expect(slugs()).toEqual(["watch/a"]);
          expect(saved().attention["watch/b"].value.enabled).toBe(false);
        } else {
          expect(slugs()).toEqual(["watch/a", "watch/b"]);
          expect(saved().timers["watch/b"]).toMatchObject({
            armedAt: 1_090,
            used: due.used + 1,
          });
        }
      } finally {
        await other.ctx.fiber.dispose();
      }
    } finally {
      turn.resolve();
      await first.ctx.fiber.dispose();
    }
  },
);

it("runs a one-time reminder a waiting copy loaded mid-handoff once the holder puts it back and lets the agent go", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const shared = new Map<string, string>();
  const handoff = gate();
  const handedOff = gate();
  const restore = gate();
  const restoring = gate();
  const open = (hold = false) =>
    fileStore(
      new Map(shared),
      async (key, value) => {
        if (hold && key === record) {
          if (value?.includes('"delivery":"handing-off"')) {
            handoff.resolve();
            await handedOff.promise;
          } else if (shared.get(record)?.includes("handing-off")) {
            restoring.resolve();
            await restore.promise;
          }
        }
        if (value === null) shared.delete(key);
        else shared.set(key, value);
      },
      async (key, value) => {
        const held = shared.get(key);
        if (held !== undefined) return held;
        shared.set(key, value);
        return null;
      },
      async (key) => shared.get(key) ?? null,
    );
  const a = await setup({ identities: [echo], storage: open(true) });
  let b: Fixture | undefined;
  try {
    await a.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": { ...timer, max_occurrences: 1 } },
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await handoff.promise;
    // Its last community disconnects while the handoff saves, so its turn
    // never starts and it puts the occurrence back before letting go.
    a.connect(false);
    await vi.advanceTimersByTimeAsync(1_000);
    handedOff.resolve();
    await restoring.promise;
    expect(shared.get(record)).toContain('"delivery":"handing-off"');
    // The waiting copy starts now, with the handoff saved.
    b = await setup({
      identities: [echo],
      storage: open(),
      extend: ({ native }) => native.claim.mockResolvedValue(false),
    });
    restore.resolve();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(
      JSON.parse(shared.get(record) ?? "{}").timers["watch/tick"],
    ).toMatchObject({ used: 0 });
    await vi.waitFor(() => expect(a.native.release).toHaveBeenCalledWith(bot));
    a.native.claim.mockResolvedValue(false);
    b.native.claim.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(a.run).not.toHaveBeenCalled();
    expect(b.run).toHaveBeenCalledOnce();
    expect(shared.get(record)).not.toContain("handing-off");
  } finally {
    handedOff.resolve();
    restore.resolve();
    await a.ctx.fiber.dispose();
    await b?.ctx.fiber.dispose();
  }
});

it.each([
  ["prompt", 0],
  ["prompt", 1],
  ["Interest instructions", 0],
] as const)(
  "keeps another copy's %s edit and puts the occurrence back once while putting it back keeps failing, with the record then unreadable %i times",
  async (edit, unreadable) => {
    const reads = unreadableAfterStale(unreadable);
    let recovered = false;
    const { f, files } = await unstarted(
      () => recovered,
      {
        "interest/default": { type: "interest", instructions: "Be brief." },
        "watch/tick": { ...timer, max_occurrences: 1 },
      },
      reads.read,
    );
    try {
      // Another copy, reading the file fresh, edits only the wording.
      const theirs = JSON.parse(files.get(record) ?? "{}");
      if (edit === "prompt")
        theirs.attention["watch/tick"].value.prompt = "check in twice";
      else theirs.attention["interest/default"].value.instructions = "Be kind.";
      files.set(record, JSON.stringify(theirs));
      reads.arm(true);
      recovered = true;
      // Unreadable, putting it back waits out its backoff before it runs.
      for (
        let waited = 0;
        !f.run.mock.calls.length && waited < 700;
        waited += 5
      )
        await vi.advanceTimersByTimeAsync(5_000);
      const saved = JSON.parse(files.get(record) ?? "{}");
      // It ran once, as reworded, so the spent one-time reminder is gone.
      expect(f.run.mock.calls[0]?.[0].trigger).toMatchObject({
        type: "timer",
        timer: { prompt: edit === "prompt" ? "check in twice" : "check in" },
      });
      if (edit !== "prompt")
        expect(saved.attention["interest/default"].value.instructions).toBe(
          "Be kind.",
        );
      expect(files.get(record)).not.toContain("handing-off");
      await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
      await vi.advanceTimersByTimeAsync(5_000);
      expect(f.run).toHaveBeenCalledOnce();
      expect(reads.failed()).toBe(unreadable);
    } finally {
      vi.mocked(console.warn).mockRestore();
      await f.ctx.fiber.dispose();
    }
  },
);

it("leaves another copy's new schedule unwritten while putting an occurrence back keeps failing", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  let recovered = false;
  const { f, files } = await unstarted(() => recovered);
  try {
    const theirs = JSON.parse(files.get(record) ?? "{}");
    theirs.attention["watch/tick"].value.interval_secs = 90;
    files.set(record, JSON.stringify(theirs));
    const saved = files.get(record);
    recovered = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(files.get(record)).toBe(saved);
    expect(f.run).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
    await f.ctx.fiber.dispose();
  }
});

it("never sends again a delivered reminder whose settle meets another copy's prompt edit", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const turn = gate();
  const { files, storage } = disk();
  const f = await setup({ identities: [echo], storage });
  try {
    f.run.mockImplementation(async ({ trigger }) => {
      if (trigger.type === "timer") await turn.promise;
    });
    await f.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": timer },
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
    const theirs = JSON.parse(files.get(record) ?? "{}");
    theirs.attention["watch/tick"].value.prompt = "check in twice";
    files.set(record, JSON.stringify(theirs));
    turn.resolve();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.run).toHaveBeenCalledOnce();
    expect(
      JSON.parse(files.get(record) ?? "{}").attention["watch/tick"].value
        .prompt,
    ).toBe("check in twice");
  } finally {
    turn.resolve();
    await f.ctx.fiber.dispose();
  }
});

it("reads an unchanged spent reminder left uncertain once, and again only once the agent comes back", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { disk: shared, open } = sharedFiles();
  const first = await setup({ identities: [echo], storage: open() });
  first.run.mockImplementation(() => new Promise(() => {}));
  await first.service.save(bot, {
    attentionEnabled: true,
    attention: { "watch/tick": { ...timer, max_occurrences: 1 } },
  });
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() => expect(first.run).toHaveBeenCalledOnce());
  // The app quits mid-delivery.
  const crash = new Map(shared);
  await first.ctx.fiber.dispose();
  expect(crash.get(record)).toContain('"delivery":"handing-off"');
  const { disk: again, open: reopen } = sharedFiles(Object.fromEntries(crash));
  const store = reopen();
  let reads = 0;
  const second = await setup({
    identities: [echo],
    storage: {
      ...store,
      read: async (key) => {
        if (key === record) reads++;
        return store.read(key);
      },
    },
  });
  try {
    await vi.advanceTimersByTimeAsync(10_000);
    const seen = reads;
    expect(seen).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(reads).toBe(seen);
    // Another copy holds the agent for a while, then gives it back.
    const asked = second.native.claim.mock.calls.length;
    second.native.claim.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(second.native.claim.mock.calls.length).toBeGreaterThan(asked);
    second.native.claim.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(reads).toBe(seen + 1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(reads).toBe(seen + 1);
    expect(second.run).not.toHaveBeenCalled();
    expect(again.get(record)).toContain('"delivery":"handing-off"');
  } finally {
    await second.ctx.fiber.dispose();
  }
});

it("never runs a reminder again in a session whose saves keep failing", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const files = new Map<string, string>();
  let failing = false;
  // Browser storage: no read of the file as saved, so no durable handoff.
  const storage = fileStore(new Map(), async (key, value) => {
    if (failing && key === record) throw new Error("quota exceeded");
    if (value === null) files.delete(key);
    else files.set(key, value);
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const f = await setup({ identities: [echo], storage });
  try {
    await f.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": { ...timer, max_occurrences: 1 } },
    });
    failing = true;
    for (let second = 0; second < 180 && f.run.mock.calls.length < 3; second++)
      await vi.advanceTimersByTimeAsync(1_000);
    expect(f.run).toHaveBeenCalledOnce();
  } finally {
    warn.mockRestore();
    error.mockRestore();
    await f.ctx.fiber.dispose();
  }
});

it("puts back a one-time reminder whose handoff saved but reported failure, and runs it once", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  let broken = true;
  const { files, storage } = disk(async (value) => {
    // The file is replaced, then removing its old copy fails.
    if (broken && value?.includes('"delivery":"handing-off"')) {
      files.set(record, value);
      throw new Error("could not remove the old file");
    }
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const f = await setup({ identities: [echo], storage });
  try {
    await f.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": { ...timer, max_occurrences: 1 } },
    });
    const restored: string[] = [];
    await vi.advanceTimersByTimeAsync(61_000);
    for (let second = 0; second < 30; second++) {
      await vi.advanceTimersByTimeAsync(1_000);
      restored.push(files.get(record) ?? "");
    }
    // Each failed handoff is put back; the turn never starts.
    expect(f.run).not.toHaveBeenCalled();
    expect(
      restored.some(
        (text) =>
          !text.includes("handing-off") &&
          JSON.parse(text).timers["watch/tick"]?.used === 0,
      ),
    ).toBe(true);
    broken = false;
    await vi.advanceTimersByTimeAsync(400_000);
    expect(f.run).toHaveBeenCalledOnce();
    expect(files.get(record)).not.toContain("handing-off");
  } finally {
    warn.mockRestore();
    error.mockRestore();
    await f.ctx.fiber.dispose();
  }
});

it("shows a repeating reminder as delivered once the copy that held it settles it and lets the agent go", async () => {
  vi.useFakeTimers({ now: 100_000_000 });
  const { disk: shared, open } = sharedFiles();
  const turn = gate();
  const a = await setup({ identities: [echo], storage: open() });
  let b: Fixture | undefined;
  try {
    a.run.mockImplementation(async ({ trigger }) => {
      if (trigger.type === "timer") await turn.promise;
    });
    await a.service.save(bot, {
      attentionEnabled: true,
      attention: {
        "watch/tick": { ...timer, interval_secs: 86_400, armed_at: 13_660 },
      },
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(a.run).toHaveBeenCalledOnce());
    b = await setup({
      identities: [echo],
      storage: open(),
      extend: ({ native }) => native.claim.mockResolvedValue(false),
    });
    expect(b.service.find(bot)?.timers["watch/tick"]?.delivery).toBe(
      "uncertain",
    );
    turn.resolve();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(shared.get(record)).not.toContain("delivery");
    a.native.claim.mockResolvedValue(false);
    b.native.claim.mockResolvedValue(true);
    a.connect(false);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(b.service.find(bot)?.timers["watch/tick"]?.delivery).toBeUndefined();
    expect(b.run).not.toHaveBeenCalled();
  } finally {
    turn.resolve();
    await a.ctx.fiber.dispose();
    await b?.ctx.fiber.dispose();
  }
});

it("puts back a one-time reminder whose handoff saved but reported failure while the file is briefly unreadable", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  let broken = true;
  let unreadable = 0;
  const { files, storage } = disk(async (value) => {
    if (broken && value?.includes('"delivery":"handing-off"')) {
      files.set(record, value);
      // The next reads of the file fail too.
      unreadable = 2;
      throw new Error("could not remove the old file");
    }
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const f = await setup({
    identities: [echo],
    storage: reading(storage, () => {
      if (unreadable <= 0) return;
      unreadable--;
      throw new Error("record unreadable");
    }),
  });
  try {
    await f.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": { ...timer, max_occurrences: 1 } },
    });
    await vi.advanceTimersByTimeAsync(61_000);
    broken = false;
    await vi.advanceTimersByTimeAsync(400_000);
    expect(unreadable).toBe(0);
    expect(f.run).toHaveBeenCalledOnce();
    expect(files.get(record)).not.toContain("handing-off");
  } finally {
    warn.mockRestore();
    error.mockRestore();
    await f.ctx.fiber.dispose();
  }
});

it("leaves another copy's matching handoff alone when this copy's handoff save is refused", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { files, storage } = disk();
  let theirs = "";
  let writes = 0;
  const refusing: AgentStore = {
    ...storage,
    set: async (key, value, until) => {
      if (key === record && theirs) writes++;
      if (
        key === record &&
        !theirs &&
        until &&
        value?.includes('"delivery":"handing-off"')
      ) {
        // Another copy saves the same occurrence first.
        theirs = value;
        files.set(record, theirs);
      }
      return storage.set(key, value, until);
    },
  };
  const f = await setup({ identities: [echo], storage: refusing });
  try {
    await f.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": { ...timer, max_occurrences: 1 } },
    });
    await vi.advanceTimersByTimeAsync(180_000);
    expect(theirs).not.toBe("");
    expect(f.run).not.toHaveBeenCalled();
    expect(files.get(record)).toBe(theirs);
    expect(writes).toBe(0);
  } finally {
    await f.ctx.fiber.dispose();
  }
});

it("stops reading a handoff that reported failure once another copy holds the agent", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  let unreadable = true;
  const { files, storage } = disk(async (value) => {
    if (value?.includes('"delivery":"handing-off"')) {
      files.set(record, value);
      throw new Error("could not remove the old file");
    }
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  let reads = 0;
  const f = await setup({
    identities: [echo],
    storage: reading(storage, () => {
      if (!files.get(record)?.includes("handing-off") || !unreadable) return;
      reads++;
      throw new Error("record unreadable");
    }),
  });
  try {
    await f.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": { ...timer, max_occurrences: 1 } },
    });
    await vi.advanceTimersByTimeAsync(70_000);
    expect(reads).toBeGreaterThan(0);
    // Another copy takes the agent while this one waits to read it again.
    const asked = f.native.claim.mock.calls.length;
    f.native.claim.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(f.native.claim.mock.calls.length).toBeGreaterThan(asked);
    const theirs = "the other copy's record";
    files.set(record, theirs);
    unreadable = false;
    await vi.advanceTimersByTimeAsync(700_000);
    expect(files.get(record)).toBe(theirs);
    expect(f.run).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
    error.mockRestore();
    await f.ctx.fiber.dispose();
  }
});

it("lets the agent go while a handoff that reported failure can't be read, and reads it no more", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  let unreadable = true;
  let reads = 0;
  let writes = 0;
  let committed = false;
  const { files, storage } = disk(async (value) => {
    if (committed) writes++;
    if (!committed && value?.includes('"delivery":"handing-off"')) {
      committed = true;
      files.set(record, value);
      throw new Error("could not remove the old file");
    }
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const f = await setup({
    identities: [echo],
    storage: reading(storage, () => {
      if (!committed) return;
      reads++;
      if (unreadable) throw new Error("record unreadable");
    }),
  });
  try {
    await f.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": { ...timer, max_occurrences: 1 } },
    });
    await vi.advanceTimersByTimeAsync(61_000);
    expect(reads).toBeGreaterThan(0);
    const before = reads;
    f.connect(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.native.release).toHaveBeenCalledWith(bot);
    unreadable = false;
    await vi.advanceTimersByTimeAsync(400_000);
    expect(reads).toBe(before);
    expect(writes).toBe(0);
    expect(f.run).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
    error.mockRestore();
    await f.ctx.fiber.dispose();
  }
});

it("keeps what the new holder restored when a handoff read finishes after another copy takes the agent", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  let committed = false;
  let writes = 0;
  let reads = 0;
  let resume!: () => void;
  const inFlight = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const { files, storage } = disk(async (value) => {
    if (committed) writes++;
    if (!committed && value?.includes('"delivery":"handing-off"')) {
      committed = true;
      files.set(record, value);
      throw new Error("could not remove the old file");
    }
  });
  const slow: AgentStore = {
    ...storage,
    read: async (key) => {
      if (key !== record || !committed) return storage.read(key);
      reads++;
      if (reads === 1) throw new Error("record unreadable");
      // This read sees the handoff, then finishes only after the takeover.
      const text = await storage.read(key);
      if (reads === 2) await inFlight;
      return text;
    },
  };
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const f = await setup({ identities: [echo], storage: slow });
  try {
    await f.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": { ...timer, max_occurrences: 1 } },
    });
    await vi.advanceTimersByTimeAsync(66_000);
    expect(reads).toBe(2);
    const shown = structuredClone(f.service.find(bot)?.timers["watch/tick"]);
    expect(shown?.used).toBe(0);
    const asked = f.native.claim.mock.calls.length;
    f.native.claim.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(f.native.claim.mock.calls.length).toBeGreaterThan(asked);
    // The new holder puts back the occurrence that never started.
    const restored = JSON.parse(files.get(record) ?? "{}");
    restored.timers["watch/tick"] = shown;
    files.set(record, JSON.stringify(restored));
    resume();
    await vi.advanceTimersByTimeAsync(400_000);
    expect(f.service.find(bot)?.timers["watch/tick"]).toEqual(shown);
    expect(writes).toBe(0);
    expect(f.run).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
    error.mockRestore();
    await f.ctx.fiber.dispose();
  }
});

const { interval_secs: _interval, ...unscheduled } = timer;
const calendar = {
  ...unscheduled,
  schedule: { time: "00:17", time_zone: "UTC" },
  max_occurrences: 1,
};

it("runs a calendar reminder once when checking its failed handoff save fails once and its retry starts a turn", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  let failing = true;
  let unreadable = 0;
  const { storage } = disk(async (value) => {
    if (failing && value?.includes('"delivery":"handing-off"')) {
      failing = false;
      // Fails before reaching the file, and the next read fails too.
      unreadable = 1;
      throw new Error("disk full");
    }
  });
  let finish!: () => void;
  const turn = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const f = await setup({
    identities: [echo],
    storage: reading(storage, () => {
      if (unreadable <= 0) return;
      unreadable--;
      throw new Error("record unreadable");
    }),
  });
  f.run.mockImplementation(async ({ trigger }) => {
    if (trigger.type === "timer") await turn;
  });
  try {
    await f.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": calendar },
    });
    await vi.advanceTimersByTimeAsync(400_000);
    finish();
    await vi.advanceTimersByTimeAsync(400_000);
    expect(f.run).toHaveBeenCalledOnce();
  } finally {
    finish();
    warn.mockRestore();
    error.mockRestore();
    await f.ctx.fiber.dispose();
  }
});

it("skips a calendar reminder cancelled while its failed handoff save is checked", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  let failing = true;
  let unreadable = 0;
  const { files, storage } = disk(async (value) => {
    if (failing && value?.includes('"delivery":"handing-off"')) {
      failing = false;
      unreadable = 1;
      throw new Error("disk full");
    }
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const f = await setup({
    identities: [echo],
    storage: reading(storage, () => {
      if (unreadable <= 0) return;
      unreadable--;
      throw new Error("record unreadable");
    }),
  });
  try {
    await f.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": calendar },
    });
    await vi.advanceTimersByTimeAsync(21_000);
    const attention = f.plugin.agents.handle(bot)?.attention;
    const [held] = attention?.wakes({ watch: "tick" }).wakes ?? [];
    expect(held).toMatchObject({ state: "held" });
    attention?.cancelWake(held?.id ?? "");
    await vi.advanceTimersByTimeAsync(400_000);
    expect(f.run).not.toHaveBeenCalled();
    expect(files.get(record)).not.toContain("handing-off");
  } finally {
    warn.mockRestore();
    error.mockRestore();
    await f.ctx.fiber.dispose();
  }
});

it("runs a calendar reminder rearmed after its occurrence was cancelled while its failed handoff save was checked", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  let failing = true;
  let unreadable = 0;
  const { storage } = disk(async (value) => {
    if (failing && value?.includes('"delivery":"handing-off"')) {
      failing = false;
      unreadable = 3;
      throw new Error("disk full");
    }
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const f = await setup({
    identities: [echo],
    storage: reading(storage, () => {
      if (unreadable <= 0) return;
      unreadable--;
      throw new Error("record unreadable");
    }),
  });
  try {
    await f.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": calendar },
    });
    await vi.advanceTimersByTimeAsync(21_000);
    const attention = f.plugin.agents.handle(bot)?.attention;
    const [held] = attention?.wakes({ watch: "tick" }).wakes ?? [];
    attention?.cancelWake(held?.id ?? "");
    // Rearmed for later today while the check still waits.
    await f.service.save(bot, {
      attention: {
        "watch/tick": {
          ...calendar,
          armed_at: 1_025,
          schedule: { time: "00:30", time_zone: "UTC" },
        },
      },
    });
    await vi.advanceTimersByTimeAsync(400_000);
    expect(f.run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000_000);
    expect(f.run).toHaveBeenCalledOnce();
  } finally {
    warn.mockRestore();
    error.mockRestore();
    await f.ctx.fiber.dispose();
  }
});

it("keeps another copy's replacement saved while a cancelled reminder's failed handoff save is checked", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  let failing = true;
  let unreadable = 0;
  const { files, storage } = disk(async (value) => {
    if (failing && value?.includes('"delivery":"handing-off"')) {
      failing = false;
      unreadable = 3;
      throw new Error("disk full");
    }
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const f = await setup({
    identities: [echo],
    storage: reading(storage, () => {
      if (unreadable <= 0) return;
      unreadable--;
      throw new Error("record unreadable");
    }),
  });
  try {
    await f.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": calendar },
    });
    await vi.advanceTimersByTimeAsync(21_000);
    const attention = f.plugin.agents.handle(bot)?.attention;
    const [held] = attention?.wakes({ watch: "tick" }).wakes ?? [];
    attention?.cancelWake(held?.id ?? "");
    // Another copy saves a replacement for later today.
    const theirs = JSON.parse(files.get(record) ?? "{}");
    const replacement = {
      ...calendar,
      prompt: "later",
      armed_at: 1_022,
      schedule: { time: "00:30", time_zone: "UTC" },
    };
    theirs.attention["watch/tick"].value = replacement;
    delete theirs.timers?.["watch/tick"];
    files.set(record, JSON.stringify(theirs));
    await vi.advanceTimersByTimeAsync(400_000);
    const saved = JSON.parse(files.get(record) ?? "{}");
    expect(saved.attention["watch/tick"].value).toMatchObject(replacement);
    expect(saved.timers?.["watch/tick"]?.used ?? 0).toBe(0);
    expect(f.run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000_000);
    expect(f.run).toHaveBeenCalledOnce();
  } finally {
    warn.mockRestore();
    error.mockRestore();
    await f.ctx.fiber.dispose();
  }
});

it.each(["another copy rewords it", "saving the cancellation fails"] as const)(
  "keeps a calendar reminder cancelled while its failed handoff save is checked when %s",
  async (at) => {
    vi.useFakeTimers({ now: 1_000_000 });
    let failing = true;
    let unreadable = 0;
    let cancelling = 0;
    const { files, storage } = disk(async (value) => {
      if (failing && value?.includes('"delivery":"handing-off"')) {
        failing = false;
        unreadable = 3;
        throw new Error("disk full");
      }
      if (
        at === "saving the cancellation fails" &&
        cancelling < 2 &&
        value?.includes('"used":1')
      ) {
        cancelling++;
        throw new Error("disk full");
      }
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const f = await setup({
      identities: [echo],
      storage: reading(storage, () => {
        if (unreadable <= 0) return;
        unreadable--;
        throw new Error("record unreadable");
      }),
    });
    try {
      await f.service.save(bot, {
        attentionEnabled: true,
        attention: { "watch/tick": calendar },
      });
      await vi.advanceTimersByTimeAsync(21_000);
      const attention = f.plugin.agents.handle(bot)?.attention;
      const [held] = attention?.wakes({ watch: "tick" }).wakes ?? [];
      attention?.cancelWake(held?.id ?? "");
      if (at === "another copy rewords it") {
        const theirs = JSON.parse(files.get(record) ?? "{}");
        theirs.attention["watch/tick"].value.prompt = "reworded";
        files.set(record, JSON.stringify(theirs));
      }
      await vi.advanceTimersByTimeAsync(400_000);
      expect(f.run).not.toHaveBeenCalled();
      const saved = JSON.parse(files.get(record) ?? "{}");
      expect(saved.timers?.["watch/tick"]?.used ?? 1).toBe(1);
      if (at === "another copy rewords it")
        expect(saved.attention["watch/tick"]?.value.prompt).toBe("reworded");
      else expect(cancelling).toBe(2);
    } finally {
      warn.mockRestore();
      error.mockRestore();
      await f.ctx.fiber.dispose();
    }
  },
);

/** Browser storage: no read of the file as saved, so no durable handoff;
 * record saves fail while `failing()`. */
function browser(failing: () => boolean) {
  const files = new Map<string, string>();
  const storage = fileStore(new Map(), async (key, value) => {
    if (failing() && key === record) throw new Error("quota exceeded");
    if (value === null) files.delete(key);
    else files.set(key, value);
  });
  return { files, storage };
}

it("saves a browser reminder as spent once storage recovers before its turn ends", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  let failing = false;
  const { files, storage } = browser(() => failing);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const f = await setup({ identities: [echo], storage });
  const turn = gate();
  f.run.mockImplementation(async () => {
    await turn.promise;
  });
  try {
    await f.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": { ...timer, max_occurrences: 1 } },
    });
    failing = true;
    await vi.advanceTimersByTimeAsync(61_000);
    expect(f.run).toHaveBeenCalledOnce();
    failing = false;
    turn.resolve();
    await vi.advanceTimersByTimeAsync(300_000);
    // Reopened from the file, it isn't due again.
    expect(
      JSON.parse(files.get(record) ?? "{}").attention?.["watch/tick"],
    ).toBeUndefined();
    expect(f.run).toHaveBeenCalledOnce();
  } finally {
    turn.resolve();
    warn.mockRestore();
    await f.ctx.fiber.dispose();
  }
});

it("keeps a browser reminder's unsaved progress when another Interest's reminder finishes", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  let failing = false;
  const { files, storage } = browser(() => failing);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const f = await setup({ identities: [echo], storage });
  const runs: string[] = [];
  const turn = gate();
  f.run.mockImplementation(async ({ trigger }) => {
    if (trigger.type !== "timer") return;
    runs.push(trigger.slug);
    if (trigger.slug === "watch/b") await turn.promise;
  });
  try {
    await f.service.save(bot, {
      attentionEnabled: true,
      attention: {
        "watch/a": {
          ...timer,
          interest_id: "a",
          armed_at: 1_010,
          max_occurrences: 1,
        },
        "watch/b": { ...timer, interest_id: "b", max_occurrences: 1 },
      } as never,
    });
    // B runs from 1060; A runs at 1070 while its progress can't be saved.
    await vi.advanceTimersByTimeAsync(65_000);
    failing = true;
    await vi.advanceTimersByTimeAsync(10_000);
    failing = false;
    turn.resolve();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(runs).toEqual(["watch/b", "watch/a"]);
    expect(JSON.parse(files.get(record) ?? "{}").timers?.["watch/a"]).toEqual({
      armedAt: 1010,
      nextDue: 1130,
      used: 1,
    });
  } finally {
    turn.resolve();
    warn.mockRestore();
    await f.ctx.fiber.dispose();
  }
});

const tenMinutes = {
  type: "timer",
  interest_id: "default",
  prompt: "check in",
  enabled: true,
  interval_secs: 600,
  armed_at: 1_000,
  max_occurrences: 10,
  expires_at: null,
} as const;

it("runs a reminder another copy moved earlier after this copy failed to settle it and holds the agent again", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const files = new Map<string, string>();
  let failSettleOnce = true;
  let heldByA = true;

  const storage = fileStore(
    new Map(),
    async (key, value) => {
      if (
        failSettleOnce &&
        key === record &&
        value &&
        !value.includes('"delivery":"handing-off"') &&
        files.get(record)?.includes('"delivery":"handing-off"')
      ) {
        failSettleOnce = false;
        throw new Error("transient settle write failure");
      }
      if (value === null) files.delete(key);
      else files.set(key, value);
    },
    undefined,
    async (key) => files.get(key) ?? null,
  );

  const a = await setup({ identities: [echo], storage });
  a.native.claim.mockImplementation(async () => heldByA);

  try {
    await a.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": tenMinutes },
    });

    // t=1601: A runs occurrence 1 (due 1600 -> nextDue 2200), turn succeeds,
    // settle write fails once -> A's raw record.timers["watch/tick"] stays
    // delivery: "handing-off" (UI sees "uncertain" because handoffActive is false).
    await vi.advanceTimersByTimeAsync(601_000);
    expect(a.run).toHaveBeenCalledTimes(1);
    expect(a.service.find(bot)?.timers["watch/tick"]?.delivery).toBe(
      "uncertain",
    );

    // Custody leaves A (disconnect); B moves the next run earlier (1665 < 2200).
    heldByA = false;
    a.connect(false);
    await vi.advanceTimersByTimeAsync(2_000);

    const disk = JSON.parse(files.get(record) ?? "{}");
    disk.attention["watch/tick"].value = {
      ...tenMinutes,
      interval_secs: 60,
      armed_at: 1_605,
    };
    disk.timers["watch/tick"] = {
      armedAt: 1_605,
      nextDue: 1_665,
      used: 1,
    };
    files.set(record, JSON.stringify(disk));

    // Custody returns to A at t=1605; advance to t=1700 (past B's 1665, before A's 2200).
    heldByA = true;
    a.connect(true);
    await vi.advanceTimersByTimeAsync(95_000);

    expect(a.run).toHaveBeenCalledTimes(2);
  } finally {
    await a.ctx.fiber.dispose();
  }
});

it("settles a reminder after a waiting copy saved its handoff as uncertain and another reminder saved", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const files = new Map<string, string>();
  const makeStore = () =>
    fileStore(
      new Map(files),
      async (key, value) => {
        if (value === null) files.delete(key);
        else files.set(key, value);
      },
      undefined,
      async (key) => files.get(key) ?? null,
    );

  let releaseA!: () => void;
  const gateA = new Promise<void>((resolve) => {
    releaseA = resolve;
  });

  const a = await setup({ identities: [echo], storage: makeStore() });
  a.run.mockImplementation(async ({ trigger }) => {
    if (trigger.type === "timer" && trigger.slug === "watch/a") {
      await gateA;
    }
  });

  try {
    await a.service.save(bot, {
      attentionEnabled: true,
      attention: {
        "interest/b": { type: "interest", instructions: "other lane" },
        "watch/a": { ...tenMinutes, interval_secs: 60, max_occurrences: 5 },
        "watch/b": {
          ...tenMinutes,
          interest_id: "b",
          interval_secs: 70,
          max_occurrences: 5,
        },
      },
    });

    // t=1061: watch/a hands off and starts its turn (paused on gateA).
    await vi.advanceTimersByTimeAsync(61_000);
    expect(a.run).toHaveBeenCalledTimes(1);
    expect(files.get(record)).toContain('"delivery":"handing-off"');

    // Waiting window B opens (fresh fileStore reading disk's handing-off -> uncertain)
    // and saves an unrelated edit, rewriting watch/a on disk to delivery: "uncertain".
    const b = await setup({ identities: [echo], storage: makeStore() });
    b.native.claim.mockResolvedValue(false);
    try {
      await b.service.save(bot, {
        attention: {
          "interest/other": {
            type: "interest",
            instructions: "unrelated edit",
          },
        },
      });
    } finally {
      await b.ctx.fiber.dispose();
    }
    // Its save keeps the handoff as saved; a copy without that saves it as
    // uncertain.
    const onDisk = JSON.parse(files.get(record) ?? "{}");
    expect(onDisk.timers?.["watch/a"]?.delivery).toBe("handing-off");
    onDisk.timers["watch/a"].delivery = "uncertain";
    files.set(record, JSON.stringify(onDisk));

    // t=1071: watch/b fires and saves via withTimerOnto -> keptRecord.
    await vi.advanceTimersByTimeAsync(15_000);
    expect(a.run).toHaveBeenCalledTimes(2);

    // Now watch/a's turn finishes cleanly; it MUST settle (clear delivery), not stay uncertain.
    releaseA();
    await vi.advanceTimersByTimeAsync(15_000);

    const diskA = JSON.parse(files.get(record) ?? "{}").timers?.["watch/a"];
    const shownA = a.service.find(bot)?.timers["watch/a"];
    expect(diskA?.delivery).toBeUndefined();
    expect(shownA?.delivery).toBeUndefined();
  } finally {
    releaseA();
    await a.ctx.fiber.dispose();
  }
});

it("puts back a handoff that saved but reported failure after a waiting copy saved it as uncertain", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const files = new Map<string, string>();
  let failOnce = true;
  let unreadable = 0;

  const storageA = fileStore(
    new Map(),
    async (key, value) => {
      if (value === null) files.delete(key);
      else files.set(key, value);
      if (
        failOnce &&
        key === record &&
        value?.includes('"delivery":"handing-off"')
      ) {
        failOnce = false;
        unreadable = 1;
        throw new Error("could not remove old file after rename");
      }
    },
    undefined,
    async (key) => {
      if (unreadable > 0 && key === record) {
        unreadable--;
        throw new Error("record temporarily unreadable");
      }
      return files.get(key) ?? null;
    },
  );

  const a = await setup({ identities: [echo], storage: storageA });
  try {
    await a.service.save(bot, {
      attentionEnabled: true,
      attention: {
        "watch/tick": { ...tenMinutes, interval_secs: 60, max_occurrences: 1 },
      },
    });

    // t=1061: A writes handing-off to disk then throws; first verification read fails (backoff 5s).
    await vi.advanceTimersByTimeAsync(61_000);
    expect(a.run).not.toHaveBeenCalled();

    // Waiting window B opens (fresh fileStore reading disk's handing-off -> uncertain)
    // and saves an unrelated edit, turning disk's "handing-off" into "uncertain".
    const storageB = fileStore(
      new Map(files),
      async (key, value) => {
        if (value === null) files.delete(key);
        else files.set(key, value);
      },
      undefined,
      async (key) => files.get(key) ?? null,
    );
    const b = await setup({ identities: [echo], storage: storageB });
    b.native.claim.mockResolvedValue(false);
    try {
      await b.service.save(bot, {
        attention: {
          "interest/other": {
            type: "interest",
            instructions: "unrelated edit",
          },
        },
      });
    } finally {
      await b.ctx.fiber.dispose();
    }
    // Its save keeps the handoff as saved; a copy without that saves it as
    // uncertain.
    const onDisk = JSON.parse(files.get(record) ?? "{}");
    expect(onDisk.timers?.["watch/tick"]?.delivery).toBe("handing-off");
    onDisk.timers["watch/tick"].delivery = "uncertain";
    files.set(record, JSON.stringify(onDisk));

    // Advance past backoff: A's ownHandoffSaved reads disk.
    await vi.advanceTimersByTimeAsync(120_000);

    expect(a.run).toHaveBeenCalledOnce();
    expect(
      JSON.parse(files.get(record) ?? "{}").timers?.["watch/tick"]?.delivery,
    ).toBeUndefined();
  } finally {
    await a.ctx.fiber.dispose();
  }
});

it("keeps another copy's uncertain reminder silent when this copy takes the agent", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const files = new Map<string, string>();
  const makeStore = () =>
    fileStore(
      new Map(files),
      async (key, value) => {
        if (value === null) files.delete(key);
        else files.set(key, value);
      },
      undefined,
      async (key) => files.get(key) ?? null,
    );

  const a = await setup({ identities: [echo], storage: makeStore() });
  await a.service.save(bot, {
    attentionEnabled: true,
    attention: {
      "watch/tick": { ...tenMinutes, interval_secs: 60, max_occurrences: 1 },
    },
  });
  await a.ctx.fiber.dispose();

  const disk = JSON.parse(files.get(record) ?? "{}");
  disk.timers = {
    "watch/tick": {
      armedAt: 1_000,
      nextDue: 1_120,
      used: 1,
      delivery: "uncertain",
    },
  };
  files.set(record, JSON.stringify(disk));

  const b = await setup({ identities: [echo], storage: makeStore() });
  try {
    await vi.advanceTimersByTimeAsync(180_000);
    expect(b.run).not.toHaveBeenCalled();
    expect(b.service.find(bot)?.timers["watch/tick"]?.delivery).toBe(
      "uncertain",
    );
  } finally {
    await b.ctx.fiber.dispose();
  }
});

it("keeps the next occurrence's deadline and refuses cancelling again when an occurrence is cancelled while its failed handoff save is checked", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  let failing = true;
  let unreadable = 0;
  const { files, storage } = disk(async (value) => {
    if (failing && value?.includes('"delivery":"handing-off"')) {
      failing = false;
      unreadable = 3;
      throw new Error("disk full");
    }
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const f = await setup({
    identities: [echo],
    storage: reading(storage, () => {
      if (unreadable <= 0) return;
      unreadable--;
      throw new Error("record unreadable");
    }),
  });
  const starts: number[] = [];
  f.run.mockImplementation(async () => {
    starts.push(Date.now() / 1000);
  });
  try {
    await f.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": { ...timer, max_occurrences: 2 } },
    });
    await vi.advanceTimersByTimeAsync(61_000);
    const attention = f.plugin.agents.handle(bot)?.attention;
    const [held] = attention?.wakes({ watch: "tick" }).wakes ?? [];
    attention?.cancelWake(held?.id ?? "");
    // Cancelled, it is no longer listed, so it can't be cancelled again.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(attention?.wakes({ watch: "tick" }).wakes).toEqual([]);
    expect(() => attention?.cancelWake(held?.id ?? "")).toThrow(
      expect.objectContaining({ code: "not-found" }),
    );
    await vi.advanceTimersByTimeAsync(48_000);
    expect(f.run).not.toHaveBeenCalled();
    // The checks took 35 s; the next occurrence is still due at 1120.
    expect(JSON.parse(files.get(record) ?? "{}").timers["watch/tick"]).toEqual({
      armedAt: 1000,
      used: 1,
      nextDue: 1120,
    });
    await vi.advanceTimersByTimeAsync(400_000);
    expect(starts).toHaveLength(1);
    expect(starts[0]).toBeLessThan(1125);
  } finally {
    warn.mockRestore();
    error.mockRestore();
    await f.ctx.fiber.dispose();
  }
});

it("leaves another copy's matching handoff alone when reading the record before this copy's handoff save fails", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const files = new Map<string, string>();
  let theirs = "";
  let writes = 0;
  let reads = 0;
  const storage = fileStore(
    new Map(),
    async (key, value) => {
      if (key === record && theirs) writes++;
      if (value === null) files.delete(key);
      else files.set(key, value);
    },
    undefined,
    async (key) => {
      // The second read once due is the handoff save's own; another copy
      // saves the same occurrence's handoff just then.
      if (key === record && Date.now() >= 1_060_000 && ++reads === 2) {
        const saved = JSON.parse(files.get(record) ?? "{}");
        saved.timers = {
          "watch/tick": {
            armedAt: 1_000,
            nextDue: 1_120,
            used: 1,
            delivery: "handing-off",
          },
        };
        theirs = JSON.stringify(saved);
        files.set(record, theirs);
        throw new Error("record unreadable");
      }
      return files.get(key) ?? null;
    },
  );
  const f = await setup({ identities: [echo], storage });
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await f.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": { ...timer, max_occurrences: 1 } },
    });
    await vi.advanceTimersByTimeAsync(180_000);
    expect(theirs).not.toBe("");
    expect(f.run).not.toHaveBeenCalled();
    expect(writes).toBe(0);
    expect(files.get(record)).toBe(theirs);
  } finally {
    error.mockRestore();
    warn.mockRestore();
    await f.ctx.fiber.dispose();
  }
});

const oneShot = {
  type: "timer",
  interest_id: "default",
  prompt: "check in",
  enabled: true,
  interval_secs: 60,
  armed_at: 1_000,
  max_occurrences: 1,
  expires_at: null,
} as const;

it("keeps a delivered one-shot reminder's handoff when a copy that opened before it pauses another watch", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const files = new Map<string, string>();
  const makeStore = () =>
    fileStore(
      new Map(files),
      async (key, value) => {
        if (value === null) files.delete(key);
        else files.set(key, value);
      },
      undefined,
      async (key) => files.get(key) ?? null,
    );

  let releaseTurn!: () => void;
  const turnGate = new Promise<void>((resolve) => {
    releaseTurn = resolve;
  });

  const a = await setup({ identities: [echo], storage: makeStore() });
  a.run.mockImplementation(async () => {
    await turnGate;
  });

  let b: Awaited<ReturnType<typeof setup>> | undefined;
  try {
    await a.service.save(bot, {
      attentionEnabled: true,
      attention: {
        "watch/tick": oneShot,
        "watch/other": {
          type: "event",
          interest_id: "default",
          enabled: true,
          since: 1,
          channels: [channel],
          kinds: [9],
        },
      } as never,
    });

    // Open waiting window B BEFORE A's oneShot fires so B caches used: 0.
    b = await setup({ identities: [echo], storage: makeStore() });
    b.native.claim.mockResolvedValue(false);

    // t=1061: A saves handoff & wake history and starts its turn (paused on turnGate).
    await vi.advanceTimersByTimeAsync(61_000);
    expect(a.run).toHaveBeenCalledTimes(1);

    // While A's turn is running, B pauses the unrelated watch/other.
    const other = b.service.find(bot)?.attention["watch/other"];
    if (!other) throw new Error("Expected the other watch");
    await b.service.save(bot, {
      watchEnabled: {
        "watch/other": { enabled: false, expected: other },
      },
    });

    // A's turn finishes cleanly; advance time to see if A replays the delivered one-shot.
    releaseTurn();
    await vi.advanceTimersByTimeAsync(180_000);

    expect(a.run).toHaveBeenCalledOnce();
  } finally {
    releaseTurn();
    await b?.ctx.fiber.dispose();
    await a.ctx.fiber.dispose();
  }
});

it("keeps a held reminder cancelled when saving the cancellation fails", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const root = "e".repeat(64);
  let lookupFails = true;
  let failCancelSave = false;
  const files = new Map<string, string>();

  const storage = fileStore(
    new Map(),
    async (key, value) => {
      if (
        failCancelSave &&
        key === record &&
        value?.includes('"used":1') &&
        !value.includes('"delivery":"handing-off"')
      ) {
        failCancelSave = false;
        throw new Error("transient cancel write failure");
      }
      if (value === null) files.delete(key);
      else files.set(key, value);
    },
    undefined,
    async (key) => files.get(key) ?? null,
  );

  const a = await setup({
    identities: [echo],
    storage,
    extend: ({ native }) => {
      const query = native.query.getMockImplementation();
      native.query.mockImplementation(async (member, filters) =>
        (filters as Array<{ ids?: string[] }>).some((f) =>
          f.ids?.includes(root),
        )
          ? lookupFails
            ? []
            : [{ id: root, kind: 9, tags: [["h", channel]] } as never]
          : ((await query?.(member, filters)) ?? []),
      );
    },
  });

  try {
    await a.service.save(bot, {
      attentionEnabled: true,
      attention: {
        "watch/tick": {
          ...oneShot,
          channel,
          root,
        },
      },
    });

    // t=1061: thread lookup fails -> wake enters held backoff (no handoff written).
    await vi.advanceTimersByTimeAsync(61_000);
    expect(a.run).not.toHaveBeenCalled();

    const attention = a.plugin.agents.handle(bot)?.attention;
    const [held] = attention?.wakes({ watch: "tick" }).wakes ?? [];
    expect(held).toMatchObject({ state: "held" });

    // Cancel the held wake while failing ONLY the cancellation write.
    failCancelSave = true;
    attention?.cancelWake(held?.id ?? "");
    await vi.advanceTimersByTimeAsync(1_000);

    // Lookup recovers; advance time to see if readOffAgain restores disk's used: 0 and runs it!
    lookupFails = false;
    await vi.advanceTimersByTimeAsync(180_000);

    expect(a.run).not.toHaveBeenCalled();
  } finally {
    await a.ctx.fiber.dispose();
  }
});

it("puts back a handoff that saved but reported failure when the runner's turns end while it is checked", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const files = new Map<string, string>();
  let failHandoffSave = true;
  let unreadable = 0;

  const storage = fileStore(
    new Map(),
    async (key, value) => {
      if (value === null) files.delete(key);
      else files.set(key, value);
      if (
        failHandoffSave &&
        key === record &&
        value?.includes('"delivery":"handing-off"')
      ) {
        failHandoffSave = false;
        unreadable = 2;
        throw new Error("could not remove old file after rename");
      }
    },
    undefined,
    async (key) => {
      if (unreadable > 0 && key === record) {
        unreadable--;
        throw new Error("record unreadable");
      }
      return files.get(key) ?? null;
    },
  );

  const identities: AgentIdentity[] = [echo];
  const a = await setup({ identities, storage });
  try {
    await a.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": oneShot },
    });

    // t=1061: handoff write commits then throws, read #1 fails, handoffSaved enters 5s backoff.
    await vi.advanceTimersByTimeAsync(61_000);
    expect(a.run).not.toHaveBeenCalled();
    expect(unreadable).toBe(1);

    // Trigger endRuns() via protectionRevision change (update() -> runner.protectionRevision mismatch).
    identities[0] = { ...echo, protectionRevision: 1 };
    await a.service.refresh();

    // Advance past backoff; the unstarted reminder should still roll back and run once!
    await vi.advanceTimersByTimeAsync(400_000);

    expect(a.run).toHaveBeenCalledOnce();
    expect(files.get(record)).not.toContain("handing-off");
  } finally {
    await a.ctx.fiber.dispose();
  }
});

it.each([
  "during its turn",
  "before it ran",
  "before it ran and saves after it was removed",
] as const)(
  "keeps a delivered one-shot reminder spent when a copy that opened %s pauses another watch",
  async (when) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const { disk, open } = sharedFiles();
    const snapshot = () => JSON.parse(disk.get(`buzz.agent.v1:${bot}`) ?? "{}");
    const a = await setup({ identities: [echo], storage: open() });
    const waiting = () =>
      setup({
        identities: [echo],
        storage: open(),
        extend: ({ native }) => {
          native.claim.mockResolvedValue(false);
        },
      });
    let b: Awaited<ReturnType<typeof waiting>> | undefined;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const times: number[] = [];
    a.run.mockImplementation(async ({ trigger }) => {
      if (trigger.type === "timer") {
        times.push(Date.now() / 1000);
        await gate;
      }
    });
    try {
      await a.service.save(bot, {
        attentionEnabled: true,
        attention: {
          "watch/once": {
            type: "timer",
            interest_id: "default",
            prompt: "once",
            enabled: true,
            interval_secs: 60,
            armed_at: 1000,
            max_occurrences: 1,
            expires_at: null,
          },
          "watch/other": {
            type: "event",
            interest_id: "default",
            enabled: true,
            since: 1,
            channels: [channel],
            kinds: [9],
          },
        },
      });
      await vi.advanceTimersByTimeAsync(2_000);
      if (when !== "during its turn") b = await waiting();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(times).toHaveLength(1);
      const active = snapshot();
      expect(active.timers["watch/once"].used).toBe(1);
      if (!b) b = await waiting();
      if (when === "before it ran and saves after it was removed") {
        release();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(snapshot().attention["watch/once"]).toBeUndefined();
      }
      const expected = b.service.find(bot)?.attention["watch/other"];
      if (!expected) throw Error("missing watch");
      await b.service.save(bot, {
        watchEnabled: { "watch/other": { enabled: false, expected } },
      });
      release();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(b.run).not.toHaveBeenCalled();
    } finally {
      release();
      await b?.ctx.fiber.dispose();
      await a.ctx.fiber.dispose();
    }
    const c = await setup({ identities: [echo], storage: open() });
    try {
      await vi.advanceTimersByTimeAsync(120_000);
      expect(snapshot().attention["watch/other"]?.value.enabled).toBe(false);
      expect(times).toHaveLength(1);
      expect(c.run).not.toHaveBeenCalled();
    } finally {
      await c.ctx.fiber.dispose();
    }
  },
);

it.each(["can read the record", "can't read the record once"] as const)(
  "keeps a running one-shot reminder's handoff when a waiting copy that %s pauses another watch",
  async (when) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const { disk, open } = sharedFiles();
    const snapshot = () => JSON.parse(disk.get(`buzz.agent.v1:${bot}`) ?? "{}");
    const a = await setup({ identities: [echo], storage: open() });
    let fail = false;
    let injected = 0;
    const waiting = () =>
      setup({
        identities: [echo],
        storage: fileStore(
          new Map(disk),
          async (key, value) => {
            if (value === null) disk.delete(key);
            else disk.set(key, value);
          },
          undefined,
          async (key) => {
            if (fail && key === `buzz.agent.v1:${bot}`) {
              fail = false;
              injected++;
              throw new Error("one transient read failure on B");
            }
            return disk.get(key) ?? null;
          },
        ),
        extend: ({ native }) => {
          native.claim.mockResolvedValue(false);
        },
      });
    let b: Awaited<ReturnType<typeof waiting>> | undefined;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const times: number[] = [];
    a.run.mockImplementation(async ({ trigger }) => {
      if (trigger.type === "timer") {
        times.push(Date.now() / 1000);
        await gate;
      }
    });
    try {
      await a.service.save(bot, {
        attentionEnabled: true,
        attention: {
          "watch/once": {
            type: "timer",
            interest_id: "default",
            prompt: "once",
            enabled: true,
            interval_secs: 60,
            armed_at: 1000,
            max_occurrences: 1,
            expires_at: null,
          },
          "watch/other": {
            type: "event",
            interest_id: "default",
            enabled: true,
            since: 1,
            channels: [channel],
            kinds: [9],
          },
        },
      });
      await vi.advanceTimersByTimeAsync(2_000);
      b = await waiting();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(times).toHaveLength(1);
      const active = snapshot();
      expect(active.timers["watch/once"].used).toBe(1);

      const expected = b.service.find(bot)?.attention["watch/other"];
      if (!expected) throw Error("missing watch");
      fail = when === "can't read the record once";
      expect(active.timers["watch/once"].delivery).toBe("handing-off");
      const waitingCopy = b;
      const pause = () =>
        waitingCopy.service.save(bot, {
          watchEnabled: { "watch/other": { enabled: false, expected } },
        });
      let rejected = false;
      try {
        await pause();
      } catch {
        rejected = true;
      }
      const edited = snapshot();
      expect(injected).toBe(when === "can read the record" ? 0 : 1);
      // Unreadable, it fails rather than save over the running handoff, and
      // saves once it is tried again.
      expect(rejected).toBe(when !== "can read the record");
      expect(edited.timers?.["watch/once"]).toEqual(
        active.timers["watch/once"],
      );
      if (rejected) await pause();
      release();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(b.run).not.toHaveBeenCalled();
    } finally {
      release();
      await b?.ctx.fiber.dispose();
      await a.ctx.fiber.dispose();
    }
    const c = await setup({ identities: [echo], storage: open() });
    try {
      await vi.advanceTimersByTimeAsync(120_000);
      expect(snapshot().attention["watch/other"]?.value.enabled).toBe(false);
      expect(times).toHaveLength(1);
      expect(c.run).not.toHaveBeenCalled();
    } finally {
      await c.ctx.fiber.dispose();
    }
  },
);

it.each(["before", "delayed-read", "overlap", "during"] as const)(
  "runs a one-shot reminder once and keeps a pause a waiting copy saves at the same moment as its handoff (%s)",
  async (when) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const { disk, open } = sharedFiles();
    const snapshot = () => JSON.parse(disk.get(record) ?? "{}");
    const a = await setup({ identities: [echo], storage: open() });
    const saving = gate();
    let delay = false;
    let readAt: number | undefined;
    // Both copies save only over what they expect, in one step, as the
    // native files do; this one's read and save can wait.
    const waiting = () =>
      setup({
        identities: [echo],
        storage: fileStore(
          new Map(disk),
          async (key, value) => {
            if (value === null) disk.delete(key);
            else disk.set(key, value);
          },
          undefined,
          async (key) => {
            const result = disk.get(key) ?? null;
            if (delay && key === record && readAt === undefined) {
              readAt = Date.now();
              if (when === "delayed-read") await saving.promise;
            }
            return result;
          },
          undefined,
          async (key, value, expected) => {
            if (delay && key === record) await saving.promise;
            const current = disk.get(key) ?? null;
            if (current !== expected) return { status: "changed", current };
            disk.set(key, value);
            return { status: "saved" };
          },
        ),
        extend: ({ native }) => {
          native.claim.mockResolvedValue(false);
        },
      });
    let b: Awaited<ReturnType<typeof waiting>> | undefined;
    const turn = gate();
    const times: number[] = [];
    a.run.mockImplementation(async ({ trigger }) => {
      if (trigger.type === "timer") {
        times.push(Date.now());
        await turn.promise;
      }
    });
    try {
      await a.service.save(bot, {
        attentionEnabled: true,
        attention: {
          "watch/once": { ...timer, prompt: "once", max_occurrences: 1 },
          "watch/other": { ...watch, interest_id: "default", since: 1 },
        },
      });
      await vi.advanceTimersByTimeAsync(2_000);
      b = await waiting();
      await vi.advanceTimersByTimeAsync(
        (when === "during" ? 1_060_020 : 1_059_990) - Date.now(),
      );
      const expected = b.service.find(bot)?.attention["watch/other"];
      if (!expected) throw Error("missing watch");
      delay = true;
      const pending = b.service.save(bot, {
        watchEnabled: { "watch/other": { enabled: false, expected } },
      });
      await vi.advanceTimersByTimeAsync(0);
      if (when === "overlap" || when === "delayed-read") {
        expect(snapshot().timers?.["watch/once"]?.used).toBe(0);
        // The handoff is saved while the waiting copy's save waits.
        await vi.advanceTimersByTimeAsync(30);
        expect(snapshot().timers?.["watch/once"]?.used).toBe(1);
      }
      saving.resolve();
      await pending;
      if (when === "delayed-read") expect(readAt).toBe(1_059_990);
      if (when !== "before")
        expect(snapshot().timers?.["watch/once"]?.used).toBe(1);
      expect(snapshot().attention["watch/other"]?.value.enabled).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      turn.resolve();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(b.run).not.toHaveBeenCalled();
    } finally {
      saving.resolve();
      turn.resolve();
      await b?.ctx.fiber.dispose();
      await a.ctx.fiber.dispose();
    }
    const c = await setup({ identities: [echo], storage: open() });
    try {
      await vi.advanceTimersByTimeAsync(120_000);
      expect(snapshot().attention["watch/other"]?.value.enabled).toBe(false);
      expect(times).toHaveLength(1);
      expect(c.run).not.toHaveBeenCalled();
    } finally {
      await c.ctx.fiber.dispose();
    }
  },
);

it.each([
  ["saves over what it expects", "can read the record"],
  ["saves over what it expects", "can't read the record once"],
  ["saves without a condition", "can read the record"],
  ["saves without a condition", "can't read the record once"],
] as const)(
  "keeps a one-shot reminder another copy added when a waiting copy that %s and %s pauses another watch",
  async (writer, when) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const { disk, open } = sharedFiles();
    const snapshot = () => JSON.parse(disk.get(record) ?? "{}");
    const a = await setup({ identities: [echo], storage: open() });
    let fail = false;
    let failed = 0;
    try {
      await a.service.save(bot, {
        attentionEnabled: true,
        attention: {
          "watch/other": { ...watch, interest_id: "default", since: 1 },
        },
      });
      await vi.advanceTimersByTimeAsync(2_000);
      const b = await setup({
        identities: [echo],
        storage: fileStore(
          new Map(disk),
          async (key, value) => {
            if (value === null) disk.delete(key);
            else disk.set(key, value);
          },
          undefined,
          async (key) => {
            if (fail && key === record) {
              fail = false;
              failed++;
              throw new Error("transient read failure");
            }
            return disk.get(key) ?? null;
          },
          undefined,
          writer === "saves over what it expects"
            ? async (key, value, expected) => {
                const current = disk.get(key) ?? null;
                if (current !== expected) return { status: "changed", current };
                disk.set(key, value);
                return { status: "saved" };
              }
            : undefined,
        ),
        extend: ({ native }) => {
          native.claim.mockResolvedValue(false);
        },
      });
      try {
        const expected = b.service.find(bot)?.attention["watch/other"];
        if (!expected) throw Error("missing watch");
        await a.service.save(bot, {
          attention: {
            "watch/once": {
              ...timer,
              prompt: "once",
              armed_at: 1_002,
              max_occurrences: 1,
            },
          },
        });
        expect(b.service.find(bot)?.attention["watch/once"]).toBeUndefined();
        const added = snapshot().attention["watch/once"];
        expect(added).toBeDefined();
        fail = when === "can't read the record once";
        const pause = () =>
          b.service.save(bot, {
            watchEnabled: { "watch/other": { enabled: false, expected } },
          });
        // Unreadable, a copy that can't save over what it expects fails
        // rather than save over what it can't see, and saves when tried
        // again.
        const retry =
          writer === "saves without a condition" &&
          when === "can't read the record once";
        if (retry) {
          await expect(pause()).rejects.toThrow();
          expect(snapshot().attention["watch/once"]).toEqual(added);
        }
        await pause();
        expect(failed).toBe(when === "can read the record" ? 0 : 1);
        expect(snapshot().attention["watch/once"]).toEqual(added);
        expect(snapshot().attention["watch/other"].value.enabled).toBe(false);
      } finally {
        await b.ctx.fiber.dispose();
      }
    } finally {
      await a.ctx.fiber.dispose();
    }
    const c = await setup({ identities: [echo], storage: open() });
    try {
      await vi.advanceTimersByTimeAsync(120_000);
      expect(c.run).toHaveBeenCalledOnce();
      expect(snapshot().attention["watch/other"].value.enabled).toBe(false);
    } finally {
      await c.ctx.fiber.dispose();
    }
  },
);

/** A disk that, as the desktop's does, saves a reminder's record only over
 * what it expects, with `write` able to fail a save before anything is
 * written or hold it, and `read` able to fail this program's reads before
 * saving. Each saved record's run state for `watch/tick` is in `saves`. */
function expectingDisk(
  write?: (value: string) => Promise<void> | void,
  read?: () => Promise<void> | void,
) {
  const files = new Map<string, string>();
  const saves: unknown[] = [];
  const kept = (value: string) => {
    files.set(record, value);
    saves.push(JSON.parse(value).timers?.["watch/tick"] ?? null);
  };
  const storage = fileStore(
    new Map(),
    async (key, value) => {
      if (value === null) files.delete(key);
      else if (key === record) kept(value);
      else files.set(key, value);
    },
    undefined,
    async (key) => {
      if (key === record) await read?.();
      return files.get(key) ?? null;
    },
    undefined,
    async (key, value, expected) => {
      if (key !== record) {
        files.set(key, value);
        return { status: "saved" };
      }
      const before = files.get(key);
      try {
        await write?.(value);
      } catch (error) {
        // One that replaced the file reports failure after it.
        if (files.get(key) !== before) throw error;
        return { status: "unsaved", error: String(error) };
      }
      const current = files.get(key) ?? null;
      if (current !== expected) return { status: "changed", current };
      kept(value);
      return { status: "saved" };
    },
  );
  return { files, saves, storage };
}

it.each([
  ["readable", "rearmed", 0],
  ["readable", "restarted", 1],
  ["temporarily unreadable", "rearmed", 0],
  ["temporarily unreadable", "restarted", 1],
] as const)(
  "keeps a cancelled one-shot reminder's saved cancellation on a %s record when it is then %s",
  async (when, then, runs) => {
    vi.useFakeTimers({ now: 1_000_000 });
    let failing = true;
    let unreadable = 0;
    const unread = () => {
      if (unreadable <= 0) return;
      unreadable--;
      throw new Error("record unreadable");
    };
    const { files, saves, storage } = expectingDisk((value) => {
      if (failing && value.includes('"delivery":"handing-off"')) {
        failing = false;
        if (when === "temporarily unreadable") unreadable = 3;
        throw new Error("disk full");
      }
    }, unread);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const f = await setup({
      identities: [echo],
      storage: reading(storage, unread),
    });
    try {
      await f.service.save(bot, {
        attentionEnabled: true,
        attention: { "watch/tick": calendar },
      });
      await vi.advanceTimersByTimeAsync(21_000);
      const attention = f.plugin.agents.handle(bot)?.attention;
      const [held] = attention?.wakes({ watch: "tick" }).wakes ?? [];
      expect(held).toMatchObject({ state: "held" });
      attention?.cancelWake(held?.id ?? "");
      await vi.waitFor(() =>
        expect(
          JSON.parse(files.get(record) ?? "{}").timers["watch/tick"],
        ).toMatchObject({ used: 1 }),
      );
      // The handoff wrote nothing; the cancellation spent the occurrence.
      expect(saves).toEqual([
        { armedAt: 1_000, nextDue: 1_020, used: 0 },
        { armedAt: 1_000, nextDue: 87_420, used: 1 },
      ]);
      await f.service.save(bot, {
        attention: {
          "watch/tick": {
            ...calendar,
            armed_at: 1_025,
            schedule: { time: "00:30", time_zone: "UTC" },
          },
        },
        ...(then === "restarted" ? { restart: ["watch/tick"] } : {}),
      });
      expect(saves.at(-1)).toEqual({
        armedAt: 1_025,
        nextDue: 1_800,
        used: then === "restarted" ? 0 : 1,
      });
      await vi.advanceTimersByTimeAsync(1_000_000);
      expect(f.run).toHaveBeenCalledTimes(runs);
    } finally {
      warn.mockRestore();
      error.mockRestore();
      await f.ctx.fiber.dispose();
    }
    const reopened = await setup({
      identities: [echo],
      storage: fileStore(new Map(files), async (key, value) => {
        if (value === null) files.delete(key);
        else files.set(key, value);
      }),
    });
    try {
      await vi.advanceTimersByTimeAsync(1_000_000);
      expect(reopened.run).not.toHaveBeenCalled();
      const saved = JSON.parse(files.get(record) ?? "{}");
      // Spent, the rearmed one-shot stays; run, the restarted one is done.
      if (then === "rearmed")
        expect(saved.timers["watch/tick"]).toMatchObject({ used: 1 });
      else expect(saved.attention["watch/tick"]).toBeUndefined();
    } finally {
      await reopened.ctx.fiber.dispose();
    }
  },
);

it.each(["readable", "temporarily unreadable"] as const)(
  "keeps another copy's replacement saved before a cancelled one-shot reminder's cancellation on a %s record",
  async (when) => {
    vi.useFakeTimers({ now: 1_000_000 });
    let failing = true;
    let unreadable = 0;
    let hold: Promise<void> | undefined;
    const unread = () => {
      if (unreadable <= 0) return;
      unreadable--;
      throw new Error("record unreadable");
    };
    const cancelling = gate();
    const { files, saves, storage } = expectingDisk(async (value) => {
      if (failing && value.includes('"delivery":"handing-off"')) {
        failing = false;
        if (when === "temporarily unreadable") unreadable = 3;
        throw new Error("disk full");
      }
      await hold;
    }, unread);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const f = await setup({
      identities: [echo],
      storage: reading(storage, unread),
    });
    const replacement = {
      ...calendar,
      prompt: "later",
      armed_at: 1_022,
      schedule: { time: "00:30", time_zone: "UTC" },
    };
    try {
      await f.service.save(bot, {
        attentionEnabled: true,
        attention: { "watch/tick": calendar },
      });
      await vi.advanceTimersByTimeAsync(21_000);
      const attention = f.plugin.agents.handle(bot)?.attention;
      const [held] = attention?.wakes({ watch: "tick" }).wakes ?? [];
      expect(held).toMatchObject({ state: "held" });
      // The cancellation's save waits while another copy saves a
      // replacement for later today.
      hold = cancelling.promise;
      attention?.cancelWake(held?.id ?? "");
      await vi.advanceTimersByTimeAsync(0);
      const theirs = JSON.parse(files.get(record) ?? "{}");
      theirs.attention["watch/tick"].value = replacement;
      delete theirs.timers?.["watch/tick"];
      files.set(record, JSON.stringify(theirs));
      hold = undefined;
      cancelling.resolve();
      await vi.advanceTimersByTimeAsync(400_000);
      const saved = JSON.parse(files.get(record) ?? "{}");
      expect(saved.attention["watch/tick"].value).toMatchObject(replacement);
      expect(saved.timers?.["watch/tick"]?.used ?? 0).toBe(0);
      // Only the first arming was saved from this copy for the reminder.
      // The late save for the cancelled occurrence never spends it: this copy
      // only saves the replacement's first run state.
      expect(saves).toEqual([
        { armedAt: 1_000, nextDue: 1_020, used: 0 },
        { armedAt: 1_022, nextDue: 1_800, used: 0 },
      ]);
      expect(f.run).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000_000);
      expect(f.run).toHaveBeenCalledOnce();
    } finally {
      cancelling.resolve();
      warn.mockRestore();
      error.mockRestore();
      await f.ctx.fiber.dispose();
    }
  },
);

/** Another copy's storage on the shared `disk`, saving onto a record only
 * over what it expects, as the desktop does, with its reads before saving
 * failing while `unreadable` says so. */
function waitingStore(disk: Map<string, string>, unreadable: () => boolean) {
  return fileStore(
    new Map(disk),
    async (key, value) => {
      if (value === null) disk.delete(key);
      else disk.set(key, value);
    },
    undefined,
    async (key) => {
      if (key === record && unreadable()) throw new Error("record unreadable");
      return disk.get(key) ?? null;
    },
    undefined,
    async (key, value, expected) => {
      const current = disk.get(key) ?? null;
      if (current !== expected) return { status: "changed", current };
      disk.set(key, value);
      return { status: "saved" };
    },
  );
}

it.each(["can read the record", "can't read the record once"] as const)(
  "never replays a one-shot reminder another copy delivered when this copy that %s takes the agent over on an event",
  async (when) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const { disk, open } = sharedFiles();
    const snapshot = () => JSON.parse(disk.get(record) ?? "{}");
    let fail = false;
    const first = await setup({ identities: [echo], storage: open() });
    await first.service.save(bot, {
      attentionEnabled: true,
      attention: {
        "watch/once": { ...timer, prompt: "once", max_occurrences: 1 },
        "watch/heard": { ...watch, interest_id: "default" },
      },
    });
    const second = await setup({
      identities: [echo],
      storage: waitingStore(disk, () => {
        if (!fail) return false;
        fail = false;
        return true;
      }),
      extend: ({ native }) => native.claim.mockResolvedValue(false),
    });
    try {
      await vi.advanceTimersByTimeAsync(61_000);
      await vi.waitFor(() => expect(first.run).toHaveBeenCalledOnce());
      await vi.waitFor(() =>
        expect(snapshot().attention["watch/once"]).toBeUndefined(),
      );
      // The first copy also saves a wake of the watch.
      first.emit({
        events: [event("e0", { content: "e0", created_at: 1_065 })],
      });
      await vi.waitFor(() => expect(first.run).toHaveBeenCalledTimes(2));
      await vi.waitFor(() =>
        expect(snapshot().attentionHistory?.["watch/heard"]).toBeDefined(),
      );
      expect(second.service.find(bot)?.timers["watch/once"]).toMatchObject({
        used: 0,
      });
      // Its watch runs first, saving its wake's history.
      fail = when === "can't read the record once";
      first.native.claim.mockResolvedValue(false);
      second.native.claim.mockResolvedValue(true);
      second.emit({
        events: [event("e1", { content: "e1", created_at: 1_070 })],
      });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(
        second.run.mock.calls.map(([{ trigger }]) => trigger.type),
      ).toEqual(["watch"]);
      const saved = snapshot();
      expect(saved.attention["watch/once"]).toBeUndefined();
      expect(saved.timers?.["watch/once"]).toBeUndefined();
      // The wake the first copy saved stays beside this copy's.
      expect(
        saved.attentionHistory["watch/heard"].events.map(
          ({ text }: { text: string }) => text,
        ),
      ).toEqual(["e0", "e1"]);
    } finally {
      await second.ctx.fiber.dispose();
      await first.ctx.fiber.dispose();
    }
    const reopened = await setup({ identities: [echo], storage: open() });
    try {
      await vi.advanceTimersByTimeAsync(180_000);
      expect(reopened.run).not.toHaveBeenCalled();
    } finally {
      await reopened.ctx.fiber.dispose();
    }
  },
);

it("never replays a one-shot reminder another copy delivered when this copy starts counting another reminder", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { disk, open } = sharedFiles();
  const snapshot = () => JSON.parse(disk.get(record) ?? "{}");
  const first = await setup({ identities: [echo], storage: open() });
  await first.service.save(bot, {
    attentionEnabled: true,
    attention: {
      "watch/once": { ...timer, prompt: "once", max_occurrences: 1 },
      "watch/later": {
        ...timer,
        prompt: "later",
        interval_secs: 3_600,
        max_occurrences: 1,
      },
    },
  });
  // Saved before the second reminder kept run state.
  const saved = snapshot();
  delete saved.timers["watch/later"];
  delete saved.attention["watch/later"].value.timer_state;
  disk.set(record, JSON.stringify(saved));
  const second = await setup({
    identities: [echo],
    storage: open(),
    extend: ({ native }) => native.claim.mockResolvedValue(false),
  });
  try {
    await vi.advanceTimersByTimeAsync(61_000);
    await vi.waitFor(() => expect(first.run).toHaveBeenCalledOnce());
    await vi.waitFor(() =>
      expect(snapshot().attention["watch/once"]).toBeUndefined(),
    );
    first.native.claim.mockResolvedValue(false);
    second.native.claim.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(second.run).not.toHaveBeenCalled();
    expect(snapshot().attention["watch/once"]).toBeUndefined();
    expect(snapshot().timers["watch/later"]).toMatchObject({ used: 0 });
  } finally {
    await second.ctx.fiber.dispose();
    await first.ctx.fiber.dispose();
  }
});

it.each(["can read the record", "can't read the record once"] as const)(
  "keeps the paused Interest of a reminder another copy added when a waiting copy that %s pauses another watch",
  async (when) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const { disk, open } = sharedFiles();
    const snapshot = () => JSON.parse(disk.get(record) ?? "{}");
    let fail = false;
    const a = await setup({ identities: [echo], storage: open() });
    await a.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/other": { ...watch, interest_id: "default" } },
    });
    const b = await setup({
      identities: [echo],
      storage: waitingStore(disk, () => {
        if (!fail) return false;
        fail = false;
        return true;
      }),
      extend: ({ native }) => native.claim.mockResolvedValue(false),
    });
    const news = {
      type: "interest",
      instructions: "Summarise the news.",
    } as const;
    try {
      await a.service.save(bot, {
        attention: {
          "interest/news": news,
          "watch/once": {
            ...timer,
            interest_id: "news",
            prompt: "once",
            armed_at: 1_002,
            max_occurrences: 1,
          },
        },
      });
      await a.service.save(bot, {
        attention: { "interest/news": { ...news, paused: true } },
      });
      const expected = b.service.find(bot)?.attention["watch/other"];
      if (!expected) throw Error("missing watch");
      fail = when === "can't read the record once";
      await b.service.save(bot, {
        watchEnabled: { "watch/other": { enabled: false, expected } },
      });
      expect(snapshot().attention["interest/news"]?.value).toEqual({
        ...news,
        paused: true,
      });
      expect(snapshot().attention["watch/once"]).toBeDefined();
      expect(snapshot().attention["watch/other"].value.enabled).toBe(false);
    } finally {
      await b.ctx.fiber.dispose();
      await a.ctx.fiber.dispose();
    }
    const reopened = await setup({ identities: [echo], storage: open() });
    try {
      await vi.advanceTimersByTimeAsync(180_000);
      expect(reopened.run).not.toHaveBeenCalled();
    } finally {
      await reopened.ctx.fiber.dispose();
    }
  },
);

it.each(["edits", "removes"] as const)(
  "keeps another copy's reminder with its Interest when a waiting copy %s that Interest",
  async (edit) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const { disk, open } = sharedFiles();
    const snapshot = () => JSON.parse(disk.get(record) ?? "{}");
    const news = {
      type: "interest",
      instructions: "Summarise the news.",
    } as const;
    const a = await setup({ identities: [echo], storage: open() });
    await a.service.save(bot, {
      attentionEnabled: true,
      attention: { "interest/news": news },
    });
    const b = await setup({
      identities: [echo],
      storage: open(),
      extend: ({ native }) => native.claim.mockResolvedValue(false),
    });
    try {
      await a.service.save(bot, {
        attention: {
          "watch/once": {
            ...timer,
            interest_id: "news",
            prompt: "once",
            armed_at: 1_002,
            max_occurrences: 1,
          },
        },
      });
      const change = b.service.save(bot, {
        attention: {
          "interest/news":
            edit === "edits"
              ? { ...news, instructions: "Only the headlines." }
              : null,
        },
      });
      // An explicit edit is saved; removing the Interest a reminder still
      // uses is refused, as it would run without it.
      if (edit === "edits") await change;
      else await expect(change).rejects.toBeInstanceOf(StaleWrite);
      expect(snapshot().attention["interest/news"]?.value).toEqual(
        edit === "edits"
          ? { ...news, instructions: "Only the headlines." }
          : news,
      );
      expect(snapshot().attention["watch/once"]?.value).toMatchObject({
        interest_id: "news",
      });
    } finally {
      await b.ctx.fiber.dispose();
      await a.ctx.fiber.dispose();
    }
  },
);

/** A one-shot reminder held as its thread can't be looked up, on a disk
 * whose save of its cancellation `cancelSave` may fail, or land and then
 * fail, and the agent's custody and connection under the test's control. */
type Lost = "its last community disconnects" | "another copy takes the agent";

async function heldOneShot(
  cancelSave: (files: Map<string, string>, value: string) => void = () => {},
  read?: () => Promise<void> | void,
  object: AttentionValue = oneShot,
) {
  const root = "e".repeat(64);
  const lookup = { fails: true };
  const { files, storage } = expectingDisk((value) => {
    if (value.includes('"used":1') && !value.includes('"delivery"'))
      cancelSave(files, value);
  }, read);
  const f = await setup({
    identities: [echo],
    storage,
    extend: ({ native }) => {
      const query = native.query.getMockImplementation();
      native.query.mockImplementation(async (member, filters) =>
        (filters as Array<{ ids?: string[] }>).some((filter) =>
          filter.ids?.includes(root),
        )
          ? lookup.fails
            ? []
            : [{ id: root, kind: 9, tags: [["h", channel]] } as never]
          : ((await query?.(member, filters)) ?? []),
      );
    },
  });
  await f.service.save(bot, {
    attentionEnabled: true,
    attention: { "watch/tick": { ...object, channel, root } as AttentionValue },
  });
  await vi.advanceTimersByTimeAsync(61_000);
  const attention = f.plugin.agents.handle(bot)?.attention;
  const [held] = attention?.wakes({ watch: "tick" }).wakes ?? [];
  expect(held).toMatchObject({ state: "held" });
  if (!attention || !held) throw new Error("Expected a held wake");
  const cancel = () =>
    callAttentionTool(attention, "wake_cancel", { wake: held.id });
  const used = () =>
    JSON.parse(files.get(record) ?? "{}").timers?.["watch/tick"]?.used;
  /** Custody of the agent leaves this copy, as `lost` says, and this copy
   * knows it. */
  const lose = async (lost: Lost) => {
    if (lost === "its last community disconnects") {
      f.connect(false);
      return;
    }
    const claims = f.native.claim.mock.calls.length;
    f.native.claim.mockResolvedValue(false);
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(500);
      expect(f.native.claim.mock.calls.length).toBeGreaterThan(claims);
    });
  };
  const regain = (lost: Lost) => {
    if (lost === "its last community disconnects") f.connect(true);
    else f.native.claim.mockResolvedValue(true);
  };
  return {
    f,
    files,
    lookup,
    attention,
    held,
    cancel,
    used,
    lose,
    regain,
  };
}

it.each(["is saved", "fails once", "lands but reports failure"] as const)(
  "confirms cancelling a held one-shot reminder only once its skip %s and is saved",
  async (save) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let failures = save === "is saved" ? 0 : 1;
    const { f, files, lookup, cancel, used } = await heldOneShot(
      (disk, value) => {
        if (failures <= 0) return;
        failures--;
        if (save === "lands but reports failure") disk.set(record, value);
        throw new Error("cancel write failure");
      },
    );
    try {
      let answer: string | undefined;
      const answered = cancel().then((text) => (answer = text));
      await vi.advanceTimersByTimeAsync(save === "is saved" ? 0 : 1_000);
      // Not yet saved, it isn't confirmed.
      if (save !== "is saved") expect(answer).toBeUndefined();
      await vi.advanceTimersByTimeAsync(10_000);
      await answered;
      expect(JSON.parse(answer ?? "{}").cancelled).toMatchObject({
        state: "held",
        watch: "tick",
      });
      expect(used()).toBe(1);
      lookup.fails = false;
      await vi.advanceTimersByTimeAsync(180_000);
      expect(f.run).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      await f.ctx.fiber.dispose();
    }
    const reopened = await setup({
      identities: [echo],
      storage: fileStore(new Map(files), async (key, value) => {
        if (value === null) files.delete(key);
        else files.set(key, value);
      }),
    });
    try {
      await vi.advanceTimersByTimeAsync(180_000);
      expect(reopened.run).not.toHaveBeenCalled();
    } finally {
      await reopened.ctx.fiber.dispose();
    }
  },
);

it.each([
  "its last community disconnects",
  "another copy takes the agent",
] as const)(
  "refuses to confirm cancelling a held one-shot reminder whose skip failed to save when %s, so it still runs once",
  async (lost) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let failing = true;
    const { f, lookup, cancel, used, lose, regain } = await heldOneShot(() => {
      if (failing) throw new Error("cancel write failure");
    });
    try {
      const answered = cancel().then(
        () => "confirmed",
        (error: Error) => error.message,
      );
      // The first save failed; custody changes during its retry's wait.
      await vi.advanceTimersByTimeAsync(1_000);
      await lose(lost);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await answered).toMatch(/^invalid-operation:/);
      failing = false;
      expect(used()).toBe(0);
      // Nothing was confirmed, so the occurrence still runs, once.
      lookup.fails = false;
      regain(lost);
      await vi.advanceTimersByTimeAsync(180_000);
      await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
    } finally {
      warn.mockRestore();
      await f.ctx.fiber.dispose();
    }
  },
);

it.each(["is spent", "was replaced by another copy"] as const)(
  "confirms cancelling a reminder while its handoff that landed but reported failure is put back, once it %s",
  async (outcome) => {
    vi.useFakeTimers({ now: 1_000_000 });
    let failing = true;
    let unreadable = 0;
    const unread = () => {
      if (unreadable <= 0) return;
      unreadable--;
      throw new Error("record unreadable");
    };
    const { files, storage } = expectingDisk((value) => {
      if (failing && value.includes('"delivery":"handing-off"')) {
        failing = false;
        unreadable = 2;
        files.set(record, value);
        throw new Error("old copy not removed");
      }
    }, unread);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const f = await setup({
      identities: [echo],
      storage: reading(storage, unread),
    });
    const replacement = {
      ...calendar,
      prompt: "later",
      armed_at: 1_022,
      schedule: { time: "00:30", time_zone: "UTC" },
    };
    try {
      await f.service.save(bot, {
        attentionEnabled: true,
        attention: { "watch/tick": calendar },
      });
      await vi.advanceTimersByTimeAsync(21_000);
      const attention = f.plugin.agents.handle(bot)?.attention;
      const [held] = attention?.wakes({ watch: "tick" }).wakes ?? [];
      expect(held).toMatchObject({ state: "held" });
      if (!attention || !held) throw new Error("Expected a held wake");
      expect(files.get(record)).toContain("handing-off");
      if (outcome === "was replaced by another copy") {
        const theirs = JSON.parse(files.get(record) ?? "{}");
        theirs.attention["watch/tick"].value = replacement;
        delete theirs.timers?.["watch/tick"];
        files.set(record, JSON.stringify(theirs));
      }
      let answer: string | undefined;
      const answered = callAttentionTool(attention, "wake_cancel", {
        wake: held.id,
      }).then((text) => (answer = text));
      await vi.advanceTimersByTimeAsync(14_000);
      await answered;
      expect(JSON.parse(answer ?? "{}").cancelled).toMatchObject({
        watch: "tick",
      });
      const saved = JSON.parse(files.get(record) ?? "{}");
      expect(saved.timers?.["watch/tick"]?.delivery).toBeUndefined();
      if (outcome === "is spent") {
        expect(saved.timers["watch/tick"]).toMatchObject({ used: 1 });
        await vi.advanceTimersByTimeAsync(1_000_000);
        expect(f.run).not.toHaveBeenCalled();
      } else {
        // The replacement is left alone, unspent, and runs once.
        expect(saved.attention["watch/tick"].value).toMatchObject(replacement);
        expect(saved.timers?.["watch/tick"]?.used ?? 0).toBe(0);
        await vi.advanceTimersByTimeAsync(1_000_000);
        expect(f.run).toHaveBeenCalledOnce();
      }
    } finally {
      warn.mockRestore();
      error.mockRestore();
      await f.ctx.fiber.dispose();
    }
  },
);

it.each([
  "its last community disconnects",
  "another copy takes the agent",
] as const)(
  "refuses to confirm cancelling a held one-shot reminder when %s while its skip is being saved",
  async (lost) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const reading = gate();
    let hold = false;
    const { f, lookup, cancel, used, lose, regain } = await heldOneShot(
      undefined,
      () => (hold ? reading.promise : undefined),
    );
    try {
      // The skip's save reads the record, and custody changes before it
      // saves.
      hold = true;
      const answered = cancel().then(
        () => "confirmed",
        (error: Error) => error.message,
      );
      await vi.advanceTimersByTimeAsync(0);
      // Another copy's claim is found when this copy's lease runs out.
      if (lost === "another copy takes the agent")
        f.native.claim.mockResolvedValue(false);
      else await lose(lost);
      await vi.advanceTimersByTimeAsync(12_000);
      hold = false;
      reading.resolve();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await answered).toMatch(/^invalid-operation:/);
      expect(used()).toBe(0);
      lookup.fails = false;
      regain(lost);
      await vi.advanceTimersByTimeAsync(180_000);
      await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
    } finally {
      reading.resolve();
      warn.mockRestore();
      await f.ctx.fiber.dispose();
    }
  },
);

it.each([
  ["rewords", 1, 1],
  ["allows one more run of", 1, 2],
  ["rearms", 1, 1],
  ["restarts", 0, 2],
] as const)(
  "keeps the run state another copy saved as fits when a waiting copy %s a reminder",
  async (edit, used, runs) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const { disk, open } = sharedFiles();
    const snapshot = () => JSON.parse(disk.get(record) ?? "{}");
    const twice = { ...timer, max_occurrences: 2 };
    const first = await setup({ identities: [echo], storage: open() });
    await first.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": twice },
    });
    const second = await setup({
      identities: [echo],
      storage: open(),
      extend: ({ native }) => native.claim.mockResolvedValue(false),
    });
    try {
      await vi.advanceTimersByTimeAsync(61_000);
      await vi.waitFor(() => expect(first.run).toHaveBeenCalledOnce());
      await vi.waitFor(() =>
        expect(snapshot().timers["watch/tick"]).toMatchObject({ used: 1 }),
      );
      expect(second.service.find(bot)?.timers["watch/tick"]).toMatchObject({
        used: 0,
      });
      // An edit to its definition keeps the occurrences used, and so does
      // a rearm; only a restart starts them again.
      await second.service.save(bot, {
        attention: {
          "watch/tick":
            edit === "rewords"
              ? { ...twice, prompt: "reworded" }
              : edit === "allows one more run of"
                ? { ...twice, max_occurrences: 3 }
                : { ...twice, armed_at: 1_070 },
        },
        ...(edit === "restarts" ? { restart: ["watch/tick"] } : {}),
      });
      expect(snapshot().timers["watch/tick"]).toMatchObject({ used });
      expect(second.service.find(bot)?.timers["watch/tick"]).toMatchObject({
        used,
      });
      first.native.claim.mockResolvedValue(false);
      second.native.claim.mockResolvedValue(true);
      await vi.advanceTimersByTimeAsync(600_000);
      // It goes on from the runs saved.
      await vi.waitFor(() => expect(second.run).toHaveBeenCalledTimes(runs));
      await vi.advanceTimersByTimeAsync(600_000);
      expect(second.run).toHaveBeenCalledTimes(runs);
      expect(first.run).toHaveBeenCalledOnce();
    } finally {
      await second.ctx.fiber.dispose();
      await first.ctx.fiber.dispose();
    }
  },
);

it.each(["rewords", "rearms"] as const)(
  "refuses a waiting copy that %s a one-shot reminder another copy already ran and removed, and shows it as saved",
  async (edit) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const { disk, open } = sharedFiles();
    const snapshot = () => JSON.parse(disk.get(record) ?? "{}");
    const once = { ...timer, max_occurrences: 1 };
    const first = await setup({ identities: [echo], storage: open() });
    await first.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": once },
    });
    const second = await setup({
      identities: [echo],
      storage: open(),
      extend: ({ native }) => native.claim.mockResolvedValue(false),
    });
    try {
      await vi.advanceTimersByTimeAsync(61_000);
      await vi.waitFor(() => expect(first.run).toHaveBeenCalledOnce());
      await vi.waitFor(() =>
        expect(snapshot().attention["watch/tick"]).toBeUndefined(),
      );
      expect(second.service.find(bot)?.attention["watch/tick"]).toBeDefined();
      const change = second.service.save(bot, {
        attention: {
          "watch/tick":
            edit === "rewords"
              ? { ...once, prompt: "reworded" }
              : { ...once, armed_at: 1_070 },
        },
      });
      await expect(change).rejects.toBeInstanceOf(StaleWrite);
      expect(snapshot().attention["watch/tick"]).toBeUndefined();
      // It shows the record as saved, so a new reminder starts from there.
      expect(second.service.find(bot)?.attention["watch/tick"]).toBeUndefined();
      first.native.claim.mockResolvedValue(false);
      second.native.claim.mockResolvedValue(true);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(second.run).not.toHaveBeenCalled();
    } finally {
      await second.ctx.fiber.dispose();
      await first.ctx.fiber.dispose();
    }
  },
);

it("keeps an Interest another copy paused when a waiting copy rewords its only reminder", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { disk, open } = sharedFiles();
  const snapshot = () => JSON.parse(disk.get(record) ?? "{}");
  const news = {
    type: "interest",
    instructions: "Summarise the news.",
  } as const;
  const later = {
    ...timer,
    interest_id: "news",
    interval_secs: 600,
    max_occurrences: 1,
  };
  const first = await setup({ identities: [echo], storage: open() });
  await first.service.save(bot, {
    attentionEnabled: true,
    attention: { "interest/news": news, "watch/tick": later },
  });
  const second = await setup({
    identities: [echo],
    storage: open(),
    extend: ({ native }) => native.claim.mockResolvedValue(false),
  });
  try {
    await first.service.save(bot, {
      attention: { "interest/news": { ...news, paused: true } },
    });
    await second.service.save(bot, {
      attention: { "watch/tick": { ...later, prompt: "reworded" } },
    });
    expect(snapshot().attention["interest/news"].value).toEqual({
      ...news,
      paused: true,
    });
    expect(snapshot().attention["watch/tick"].value.prompt).toBe("reworded");
  } finally {
    await second.ctx.fiber.dispose();
    await first.ctx.fiber.dispose();
  }
  const reopened = await setup({ identities: [echo], storage: open() });
  try {
    await vi.advanceTimersByTimeAsync(1_200_000);
    expect(reopened.run).not.toHaveBeenCalled();
  } finally {
    await reopened.ctx.fiber.dispose();
  }
});

it("refuses to confirm cancelling a held one-shot reminder whose Interest another copy pauses while its skip is being saved, so it runs once resumed", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const reading = gate();
  let hold = false;
  const { f, files, lookup, cancel, used } = await heldOneShot(undefined, () =>
    hold ? reading.promise : undefined,
  );
  const interest = (paused: boolean) => {
    const theirs = JSON.parse(files.get(record) ?? "{}");
    const value = theirs.attention["interest/default"].value;
    theirs.attention["interest/default"].value = paused
      ? { ...value, paused: true }
      : (({ paused: _, ...rest }) => rest)(value);
    files.set(record, JSON.stringify(theirs));
  };
  try {
    hold = true;
    const answered = cancel().then(
      () => "confirmed",
      (error: Error) => error.message,
    );
    await vi.advanceTimersByTimeAsync(0);
    // Another copy pauses its Interest before the skip's save reads it.
    interest(true);
    hold = false;
    reading.resolve();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await answered).toMatch(/^invalid-operation:/);
    expect(used()).toBe(0);
    // Resumed, the occurrence that wasn't cancelled runs once.
    lookup.fails = false;
    interest(false);
    await f.service.save(bot, {
      attention: {
        "interest/default": JSON.parse(files.get(record) ?? "{}").attention[
          "interest/default"
        ].value,
      },
    });
    await vi.advanceTimersByTimeAsync(180_000);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
  } finally {
    reading.resolve();
    warn.mockRestore();
    await f.ctx.fiber.dispose();
  }
});

it("refuses to confirm cancelling a reminder being put back whose Interest another copy pauses meanwhile, as its handoff's outcome isn't known, and it never runs", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  let failing = true;
  let unreadable = 0;
  let hold = false;
  const reading = gate();
  const read = async () => {
    if (hold) await reading.promise;
    if (unreadable <= 0) return;
    unreadable--;
    throw new Error("record unreadable");
  };
  const { files, storage } = expectingDisk((value) => {
    if (failing && value.includes('"delivery":"handing-off"')) {
      failing = false;
      unreadable = 2;
      files.set(record, value);
      throw new Error("old copy not removed");
    }
  }, read);
  const interest = (paused: boolean) => {
    const theirs = JSON.parse(files.get(record) ?? "{}");
    const value = theirs.attention["interest/default"].value;
    theirs.attention["interest/default"].value = paused
      ? { ...value, paused: true }
      : (({ paused: _, ...rest }) => rest)(value);
    files.set(record, JSON.stringify(theirs));
  };
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const f = await setup({ identities: [echo], storage });
  try {
    await f.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": calendar },
    });
    await vi.advanceTimersByTimeAsync(21_000);
    const attention = f.plugin.agents.handle(bot)?.attention;
    const [held] = attention?.wakes({ watch: "tick" }).wakes ?? [];
    expect(held).toMatchObject({ state: "held" });
    if (!attention || !held) throw new Error("Expected a held wake");
    hold = true;
    const answered = callAttentionTool(attention, "wake_cancel", {
      wake: held.id,
    }).then(
      () => "confirmed",
      (failure: Error) => failure.message,
    );
    await vi.advanceTimersByTimeAsync(0);
    interest(true);
    hold = false;
    reading.resolve();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await answered).toMatch(/^invalid-operation:/);
    // The handoff that reported failure is still saved, unsettled, so the
    // occurrence counts as one that may have started.
    expect(
      JSON.parse(files.get(record) ?? "{}").timers["watch/tick"],
    ).toMatchObject({ used: 1, delivery: "handing-off" });
    interest(false);
    await f.service.save(bot, {
      attention: {
        "interest/default": JSON.parse(files.get(record) ?? "{}").attention[
          "interest/default"
        ].value,
      },
    });
    await vi.advanceTimersByTimeAsync(1_000_000);
    expect(f.run).not.toHaveBeenCalled();
  } finally {
    reading.resolve();
    warn.mockRestore();
    error.mockRestore();
    await f.ctx.fiber.dispose();
  }
  const reopened = await setup({
    identities: [echo],
    storage: fileStore(new Map(files), async (key, value) => {
      if (value === null) files.delete(key);
      else files.set(key, value);
    }),
  });
  try {
    await vi.advanceTimersByTimeAsync(1_000_000);
    expect(reopened.run).not.toHaveBeenCalled();
  } finally {
    await reopened.ctx.fiber.dispose();
  }
});

it("refuses to confirm cancelling a held one-shot reminder whose deadline another copy moves while its skip is being saved, so it runs once then", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const reading = gate();
  let hold = false;
  const { f, files, lookup, cancel, used } = await heldOneShot(undefined, () =>
    hold ? reading.promise : undefined,
  );
  try {
    hold = true;
    const answered = cancel().then(
      () => "confirmed",
      (error: Error) => error.message,
    );
    await vi.advanceTimersByTimeAsync(0);
    // Another copy moves the occurrence later before the skip's save reads
    // the record.
    const theirs = JSON.parse(files.get(record) ?? "{}");
    theirs.timers["watch/tick"] = {
      ...theirs.timers["watch/tick"],
      nextDue: 1_300,
    };
    files.set(record, JSON.stringify(theirs));
    hold = false;
    reading.resolve();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await answered).toMatch(/^invalid-operation:/);
    expect(used()).toBe(0);
    lookup.fails = false;
    await vi.advanceTimersByTimeAsync(400_000);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
  } finally {
    reading.resolve();
    warn.mockRestore();
    await f.ctx.fiber.dispose();
  }
});

it.each([
  ["rearmed and spent the reminder", "rewords it"],
  ["rearmed and spent the reminder", "clears its thread root"],
  ["paused the reminder", "rewords it"],
  ["paused its Interest", "rewords the Interest"],
] as const)(
  "refuses a waiting copy's stale edit once another copy %s, and a copy opened later never runs it past either deadline, when it %s",
  async (theirs, edit) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const { disk, open } = sharedFiles();
    const snapshot = () => JSON.parse(disk.get(record) ?? "{}");
    const news = {
      type: "interest",
      instructions: "Summarise the news.",
    } as const;
    const hourly = {
      ...timer,
      interest_id: "news",
      interval_secs: 3_600,
      max_occurrences: 1,
      ...(edit === "clears its thread root" && { channel, root }),
    };
    const { root: _cleared, ...rootless } = { root: undefined, ...hourly };
    const first = await setup({ identities: [echo], storage: open() });
    await first.service.save(bot, {
      attentionEnabled: true,
      attention: { "interest/news": news, "watch/tick": hourly },
    });
    const second = await setup({
      identities: [echo],
      storage: open(),
      extend: ({ native }) => native.claim.mockResolvedValue(false),
    });
    try {
      if (theirs === "rearmed and spent the reminder") {
        await first.service.save(bot, {
          attention: {
            "watch/tick": { ...hourly, interval_secs: 60, armed_at: 1_060 },
          },
        });
        // Its held occurrence cancelled, as the copy holding it saves it.
        const saved = snapshot();
        saved.timers["watch/tick"] = {
          ...saved.timers["watch/tick"],
          used: 1,
          nextDue: 1_180,
        };
        disk.set(record, JSON.stringify(saved));
      } else if (theirs === "paused the reminder")
        await first.service.save(bot, {
          attention: { "watch/tick": { ...hourly, enabled: false } },
        });
      else
        await first.service.save(bot, {
          attention: { "interest/news": { ...news, paused: true } },
        });
      const before = snapshot();
      await first.ctx.fiber.dispose();
      await expect(
        second.service.save(bot, {
          attention:
            edit === "rewords the Interest"
              ? { "interest/news": { ...news, instructions: "Reworded." } }
              : edit === "clears its thread root"
                ? { "watch/tick": rootless }
                : { "watch/tick": { ...hourly, prompt: "reworded" } },
        }),
      ).rejects.toBeInstanceOf(StaleWrite);
      expect(snapshot().attention).toEqual(before.attention);
      expect(snapshot().timers).toEqual(before.timers);
      // Shown as saved, to be edited again from there.
      const slug =
        edit === "rewords the Interest" ? "interest/news" : "watch/tick";
      expect(second.service.find(bot)?.attention[slug]?.value).toEqual(
        before.attention[slug].value,
      );
    } finally {
      await second.ctx.fiber.dispose();
      await first.ctx.fiber.dispose();
    }
    const reopened = await setup({ identities: [echo], storage: open() });
    try {
      await vi.advanceTimersByTimeAsync(4_000_000);
      expect(reopened.run).not.toHaveBeenCalled();
    } finally {
      await reopened.ctx.fiber.dispose();
    }
  },
);

it("refuses to confirm cancelling a held calendar reminder whose deadline this copy moves while its failed skip waits to be saved again, so it runs once then", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  let failures = 1;
  const { f, lookup, attention, cancel, used } = await heldOneShot(
    () => {
      if (failures <= 0) return;
      failures--;
      throw new Error("cancel write failure");
    },
    undefined,
    calendar,
  );
  try {
    const answered = cancel().then(
      () => "confirmed",
      (error: Error) => error.message,
    );
    await vi.advanceTimersByTimeAsync(1_000);
    // Moved later while the failed skip waits, with the same arming.
    const shown = await attention.show("watch/tick");
    await callAttentionTool(attention, "watch_update", {
      id: "tick",
      interest: "default",
      expected_state: shown.expected_state,
      schedule: { time: "00:40", time_zone: "UTC" },
    });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await answered).toMatch(/^invalid-operation:/);
    expect(used()).toBe(0);
    lookup.fails = false;
    await vi.advanceTimersByTimeAsync(1_800_000);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
  } finally {
    warn.mockRestore();
    await f.ctx.fiber.dispose();
  }
});

it("refuses to confirm cancelling a reminder being put back once another copy takes the agent before its save recovers, leaving its handoff as saved", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  let recovered = false;
  const { f, files } = await unstarted(() => recovered, {
    "watch/tick": { ...timer, max_occurrences: 3 },
    "watch/a": watch,
  });
  try {
    f.emit({ events: [event("e1", { content: "e1", created_at: 1_061 })] });
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
    const attention = f.run.mock.calls[0]?.[0].agent.attention;
    if (!attention) throw new Error("Expected a run");
    const answered = callAttentionTool(attention, "wake_cancel", {
      wake: "timer/tick@1060",
    }).then(
      () => "confirmed",
      (error: Error) => error.message,
    );
    await vi.advanceTimersByTimeAsync(0);
    const claims = f.native.claim.mock.calls.length;
    f.native.claim.mockResolvedValue(false);
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(500);
      expect(f.native.claim.mock.calls.length).toBeGreaterThan(claims);
    });
    recovered = true;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await answered).toMatch(/^invalid-operation:/);
    expect(
      JSON.parse(files.get(record) ?? "{}").timers["watch/tick"],
    ).toMatchObject({ delivery: "handing-off" });
  } finally {
    warn.mockRestore();
    await f.ctx.fiber.dispose();
  }
});

it("answers a reminder edit with the record as saved after another copy spent it, as watch_show then shows it, so the next edit applies", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { f, files, attention } = await heldOneShot();
  try {
    // Another copy cancelled the held occurrence, on the same schedule.
    const theirs = JSON.parse(files.get(record) ?? "{}");
    theirs.timers["watch/tick"] = {
      ...theirs.timers["watch/tick"],
      used: 1,
    };
    files.set(record, JSON.stringify(theirs));
    const before = await attention.show("watch/tick");
    const answer = JSON.parse(
      (await callAttentionTool(attention, "watch_update", {
        id: "tick",
        interest: "default",
        expected_state: before.expected_state,
        clear: ["root"],
      })) as string,
    );
    const shown = JSON.parse(
      (await callAttentionTool(attention, "watch_show", {
        id: "tick",
      })) as string,
    );
    expect(
      JSON.parse(files.get(record) ?? "{}").timers["watch/tick"],
    ).toMatchObject({ used: 1 });
    expect(answer.object).toEqual(shown.object);
    expect(answer.expected_state).toBe(shown.expected_state);
    expect(answer.state).toEqual(shown.state);
    await callAttentionTool(attention, "watch_update", {
      id: "tick",
      interest: "default",
      expected_state: answer.expected_state,
      prompt: "reworded",
    });
    expect(
      JSON.parse(files.get(record) ?? "{}").attention["watch/tick"].value,
    ).toMatchObject({ prompt: "reworded" });
    await vi.advanceTimersByTimeAsync(400_000);
    expect(f.run).not.toHaveBeenCalled();
  } finally {
    await f.ctx.fiber.dispose();
  }
});

it("saves a single copy's next edit to an Interest it resumed", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { disk, open } = sharedFiles();
  const news = { type: "interest", instructions: "v1", paused: true } as const;
  const f = await setup({ identities: [echo], storage: open() });
  try {
    await f.service.save(bot, {
      attentionEnabled: true,
      attention: {
        "interest/news": news,
        "watch/tick": { ...timer, interest_id: "news", interval_secs: 3_600 },
      },
    });
    await f.service.save(bot, {
      attention: { "interest/news": { ...news, paused: false } },
    });
    await f.service.save(bot, {
      attention: {
        "interest/news": { ...news, paused: false, instructions: "v2" },
      },
    });
    expect(
      JSON.parse(disk.get(record) ?? "{}").attention["interest/news"].value,
    ).toEqual({ type: "interest", instructions: "v2" });
  } finally {
    await f.ctx.fiber.dispose();
  }
});

it.each([
  ["rearmed and spent the reminder", "its prompt"],
  ["paused the reminder", "its prompt"],
  ["paused its Interest", "the Interest's instructions"],
] as const)(
  "keeps what another copy saved when it %s and a waiting copy saves %s unchanged, and a copy opened later never runs it past either deadline",
  async (theirs, edit) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const { disk, open } = sharedFiles();
    const snapshot = () => JSON.parse(disk.get(record) ?? "{}");
    const news = {
      type: "interest",
      instructions: "Summarise the news.",
    } as const;
    const hourly = {
      ...timer,
      interest_id: "news",
      interval_secs: 3_600,
      max_occurrences: 1,
    };
    const first = await setup({ identities: [echo], storage: open() });
    await first.service.save(bot, {
      attentionEnabled: true,
      attention: { "interest/news": news, "watch/tick": hourly },
    });
    const second = await setup({
      identities: [echo],
      storage: open(),
      extend: ({ native }) => native.claim.mockResolvedValue(false),
    });
    try {
      if (theirs === "rearmed and spent the reminder") {
        await first.service.save(bot, {
          attention: {
            "watch/tick": { ...hourly, interval_secs: 60, armed_at: 1_060 },
          },
        });
        const saved = snapshot();
        saved.timers["watch/tick"] = {
          ...saved.timers["watch/tick"],
          used: 1,
          nextDue: 1_180,
        };
        disk.set(record, JSON.stringify(saved));
      } else if (theirs === "paused the reminder")
        await first.service.save(bot, {
          attention: { "watch/tick": { ...hourly, enabled: false } },
        });
      else
        await first.service.save(bot, {
          attention: { "interest/news": { ...news, paused: true } },
        });
      const before = snapshot();
      await first.ctx.fiber.dispose();
      await second.service.save(bot, {
        attention:
          edit === "its prompt"
            ? { "watch/tick": { ...hourly, prompt: hourly.prompt } }
            : { "interest/news": { ...news, instructions: news.instructions } },
      });
      expect(snapshot().attention).toEqual(before.attention);
      expect(snapshot().timers).toEqual(before.timers);
      const slug = edit === "its prompt" ? "watch/tick" : "interest/news";
      expect(second.service.find(bot)?.attention[slug]?.value).toEqual(
        before.attention[slug].value,
      );
    } finally {
      await second.ctx.fiber.dispose();
      await first.ctx.fiber.dispose();
    }
    const reopened = await setup({ identities: [echo], storage: open() });
    try {
      await vi.advanceTimersByTimeAsync(4_000_000);
      expect(reopened.run).not.toHaveBeenCalled();
    } finally {
      await reopened.ctx.fiber.dispose();
    }
  },
);

it("keeps another copy's pause of a running recurring reminder when this copy repeats its prompt during the turn, after the turn and after reopening", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { disk, open } = sharedFiles();
  const snapshot = () => JSON.parse(disk.get(record) ?? "{}");
  const news = {
    type: "interest",
    instructions: "Summarise the news.",
  } as const;
  const minutely = {
    ...tenMinutes,
    interest_id: "news",
    interval_secs: 60,
    max_occurrences: 5,
  };
  const turn = gate();
  const a = await setup({ identities: [echo], storage: open() });
  a.run.mockImplementation(async ({ trigger }) => {
    if (trigger.type === "timer") await turn.promise;
  });
  try {
    await a.service.save(bot, {
      attentionEnabled: true,
      attention: { "interest/news": news, "watch/a": minutely },
    });
    await vi.advanceTimersByTimeAsync(61_000);
    expect(a.run).toHaveBeenCalledOnce();
    expect(disk.get(record)).toContain('"delivery":"handing-off"');
    const b = await setup({
      identities: [echo],
      storage: open(),
      extend: ({ native }) => native.claim.mockResolvedValue(false),
    });
    try {
      await b.service.save(bot, {
        attention: { "watch/a": { ...minutely, enabled: false } },
      });
    } finally {
      await b.ctx.fiber.dispose();
    }
    const attention = a.run.mock.calls[0]?.[0].agent.attention;
    if (!attention) throw new Error("Expected a run");
    const shown = await attention.show("watch/a");
    await callAttentionTool(attention, "watch_update", {
      id: "a",
      interest: "news",
      expected_state: shown.expected_state,
      prompt: minutely.prompt,
    });
    turn.resolve();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(snapshot().attention["watch/a"].value.enabled).toBe(false);
    expect(snapshot().timers["watch/a"]).toMatchObject({ used: 1 });
    expect(snapshot().timers["watch/a"].delivery).toBeUndefined();
  } finally {
    turn.resolve();
    await a.ctx.fiber.dispose();
  }
  const reopened = await setup({ identities: [echo], storage: open() });
  try {
    await vi.advanceTimersByTimeAsync(300_000);
    expect(reopened.run).not.toHaveBeenCalled();
  } finally {
    await reopened.ctx.fiber.dispose();
  }
});

it("keeps another copy's pause of an event watch, also for a copy opened next, when this copy removes again a watch it already removed, records that removal once, and still removes another", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { disk, open } = sharedFiles();
  const snapshot = () => JSON.parse(disk.get(record) ?? "{}");
  const releases = {
    type: "interest",
    instructions: "Check releases.",
  } as const;
  const kept = {
    type: "event",
    interest_id: "releases",
    enabled: true,
    since: 1,
    channels: [channel],
    kinds: [9],
  } as const;
  const first = await setup({ identities: [echo], storage: open() });
  const removals = async (slug: string) =>
    (await attentionWakes(first.storage, bot).recentActivity()).filter(
      (entry) => entry.event === "removed" && entry.id === slug.slice(6),
    );
  try {
    await first.service.save(bot, {
      attentionEnabled: true,
      attention: {
        "interest/releases": releases,
        "watch/old": kept,
        "watch/keep": kept,
      },
    });
    await first.service.save(bot, { attention: { "watch/old": null } });
    expect(await removals("watch/old")).toHaveLength(1);
    const second = await setup({
      identities: [echo],
      storage: open(),
      extend: ({ native }) => native.claim.mockResolvedValue(false),
    });
    try {
      await second.service.save(bot, {
        attention: { "watch/keep": { ...kept, enabled: false } },
      });
    } finally {
      await second.ctx.fiber.dispose();
    }
    // Removed again, as a retry does: nothing changes.
    await first.service.save(bot, { attention: { "watch/old": null } });
    expect(snapshot().attention["watch/keep"].value.enabled).toBe(false);
    expect(snapshot().attention["watch/old"]).toBeUndefined();
    expect(await removals("watch/old")).toHaveLength(1);
    const reopened = await setup({
      identities: [echo],
      storage: open(),
      extend: ({ native }) => native.claim.mockResolvedValue(false),
    });
    try {
      expect(
        reopened.service.find(bot)?.attention["watch/keep"]?.value,
      ).toMatchObject({ enabled: false });
    } finally {
      await reopened.ctx.fiber.dispose();
    }
    // A removal of a watch still there still saves and is recorded.
    await first.service.save(bot, { attention: { "watch/keep": null } });
    expect(snapshot().attention["watch/keep"]).toBeUndefined();
    expect(await removals("watch/keep")).toHaveLength(1);
  } finally {
    await first.ctx.fiber.dispose();
  }
});

it.each(["runs once it can", "is cancelled"] as const)(
  "records a held one-shot reminder as completed only once its occurrence is used, as it %s, not on each try while its thread can't be read",
  async (outcome) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { f, lookup, cancel } = await heldOneShot();
    const completions = async () =>
      (await attentionWakes(f.storage, bot).recentActivity()).filter(
        (entry) => entry.event === "completed",
      );
    try {
      // Tried again while its thread still can't be read.
      await vi.advanceTimersByTimeAsync(400_000);
      expect(f.run).not.toHaveBeenCalled();
      expect(await completions()).toEqual([]);
      if (outcome === "is cancelled") {
        await cancel();
        lookup.fails = false;
        await vi.advanceTimersByTimeAsync(400_000);
        expect(f.run).not.toHaveBeenCalled();
        expect(await completions()).toEqual([]);
        return;
      }
      lookup.fails = false;
      await vi.advanceTimersByTimeAsync(400_000);
      await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await completions()).toHaveLength(1);
    } finally {
      warn.mockRestore();
      await f.ctx.fiber.dispose();
    }
  },
);

it("records a recurring reminder as completed once, when its final occurrence runs", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { storage } = disk();
  const f = await setup({ identities: [echo], storage });
  const completions = async () =>
    (await attentionWakes(f.storage, bot).recentActivity()).filter(
      (entry) => entry.event === "completed",
    );
  try {
    await f.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": { ...timer, max_occurrences: 2 } },
    });
    await vi.advanceTimersByTimeAsync(61_000);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
    expect(await completions()).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(2));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await completions()).toHaveLength(1);
  } finally {
    await f.ctx.fiber.dispose();
  }
});

it("records no completion for a one-shot reminder whose turn never started and is being put back", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const { f } = await unstarted(() => false, {
    "watch/tick": { ...timer, max_occurrences: 1 },
  });
  try {
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.run).not.toHaveBeenCalled();
    expect(
      (await attentionWakes(f.storage, bot).recentActivity()).filter(
        (entry) => entry.event === "completed",
      ),
    ).toEqual([]);
  } finally {
    warn.mockRestore();
    await f.ctx.fiber.dispose();
  }
});
