import { invoke } from "@tauri-apps/api/core";
import { beforeEach, expect, it, vi } from "vitest";
import { loadAgentStorage, MOVED_KEY, type SetIf } from "./state";
import { StaleWrite, UnsavedWrite } from "./store";
import { memoryStorage } from "./test-fakes";

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
  invoke: vi.fn(),
}));

const key = "buzz.agent.v1:aa";
const files = new Map<string, string>();
/** Which file holds each key, as the native side tells it: a new one on
 * every save, even of the same text. */
const versions = new Map<string, string>();
let saves = 0;
const save = (name: string, value: string) => {
  files.set(name, value);
  versions.set(name, `v${++saves}`);
};
/** Runs before each conditional save the native files are asked for. */
let beforeSetIf: () => SetIf | undefined;

beforeEach(() => {
  files.clear();
  versions.clear();
  saves = 0;
  files.set(MOVED_KEY, "1");
  save(key, "old");
  beforeSetIf = () => undefined;
  vi.mocked(invoke)
    .mockReset()
    .mockImplementation(async (command, args) => {
      const {
        key: name,
        value,
        expected,
        version,
      } = (args ?? {}) as Record<string, string | null>;
      switch (command) {
        case "app_agent_take_page_recovery":
          return null;
        case "app_agent_state_load":
          if (!name) return Object.fromEntries(files);
          return files.has(name) ? { [name]: files.get(name) } : {};
        case "app_agent_state_entry":
          if (!name) throw new Error("no key");
          return files.has(name)
            ? { value: files.get(name), version: versions.get(name) ?? null }
            : null;
        case "app_agent_state_set":
          if (!name) throw new Error("no key");
          if (value === null) files.delete(name);
          else save(name, String(value));
          return null;
        case "app_agent_state_set_if": {
          if (!name || typeof value !== "string") throw new Error("no value");
          const answer = beforeSetIf();
          if (answer) return answer;
          const current = files.get(name) ?? null;
          const held = versions.get(name) ?? null;
          if (current !== expected || (version != null && version !== held))
            return { status: "changed", current, version: held };
          save(name, value);
          return { status: "saved" };
        }
      }
      throw new Error(`Unexpected native command: ${command}`);
    });
});

const onto = (saved: string | null, value: string | null) =>
  `${saved}+${value}`;
const conditional = () =>
  vi
    .mocked(invoke)
    .mock.calls.filter(([command]) => command === "app_agent_state_set_if");

it("saves onto a desktop record only over the value it read, and again over a newer one another program saved", async () => {
  const storage = await loadAgentStorage(memoryStorage());
  save(key, "theirs");
  beforeSetIf = () => {
    beforeSetIf = () => undefined;
    // Another program saves between this one's read and its save.
    save(key, "newer");
    return undefined;
  };
  await expect(storage.set(key, "mine", onto)).resolves.toBeUndefined();
  expect(files.get(key)).toBe("newer+mine");
  expect(conditional()).toEqual([
    [
      "app_agent_state_set_if",
      { key, value: "theirs+mine", expected: "theirs", version: "v2" },
    ],
    [
      "app_agent_state_set_if",
      { key, value: "newer+mine", expected: "newer", version: "v3" },
    ],
  ]);
  // A write without a condition is saved as before, and so is a conditional
  // write to a key that isn't an agent's record.
  await storage.set(key, "plain");
  expect(files.get(key)).toBe("plain");
  await storage.set("buzz.other.v1:aa", "theirs", onto);
  expect(files.get("buzz.other.v1:aa")).toBe("null+theirs");
  expect(conditional()).toHaveLength(2);
});

it("saves onto a desktop record only while it is the file it read, even when another program replaced it with the same text", async () => {
  const storage = await loadAgentStorage(memoryStorage());
  beforeSetIf = () => {
    beforeSetIf = () => undefined;
    save(key, "old");
    return undefined;
  };
  const seen: (string | null | undefined)[] = [];
  await storage.set(key, "mine", (saved, value, version) => {
    seen.push(version);
    return `${saved}+${value}`;
  });
  expect(files.get(key)).toBe("old+mine");
  expect(seen).toEqual(["v1", "v2"]);
  expect(conditional().map(([, args]) => args)).toEqual([
    { key, value: "old+mine", expected: "old", version: "v1" },
    { key, value: "old+mine", expected: "old", version: "v2" },
  ]);
});

it("saves onto what this program last saved when the record can't be read, and onto the file when that changed", async () => {
  const storage = await loadAgentStorage(memoryStorage());
  save(key, "theirs");
  const read = vi.mocked(invoke).getMockImplementation();
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "app_agent_state_entry") throw new Error("unreadable");
    return read?.(command, args);
  });
  await storage.set(key, "mine", onto);
  expect(files.get(key)).toBe("theirs+mine");
  expect(conditional().map(([, args]) => args)).toEqual([
    // Not knowing which file holds it, it asks before saving.
    { key, value: "old+mine", expected: "old", version: "" },
    { key, value: "theirs+mine", expected: "theirs", version: "v2" },
  ]);
  // Onto a copy that may be out of date, a write that seems to no longer
  // apply fails to be tried again, not as dropped.
  vi.spyOn(console, "error").mockImplementationOnce(() => {});
  await expect(
    storage.set(key, "never", (saved) =>
      saved === "theirs+mine" ? false : saved,
    ),
  ).rejects.toSatisfy(
    (error) => error instanceof UnsavedWrite && !(error instanceof StaleWrite),
  );
});

it("fails a desktop save that wrote nothing as unsaved, and one that may have landed as an error", async () => {
  const storage = await loadAgentStorage(memoryStorage());
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    beforeSetIf = () => ({ status: "unsaved", error: "Agent state is busy" });
    await expect(storage.set(key, "busy", onto)).rejects.toBeInstanceOf(
      UnsavedWrite,
    );
    expect(files.get(key)).toBe("old");
    // Another program saves before every try.
    let theirs = 0;
    beforeSetIf = () => {
      save(key, `theirs ${++theirs}`);
      return undefined;
    };
    await expect(storage.set(key, "contended", onto)).rejects.toBeInstanceOf(
      UnsavedWrite,
    );
    expect(theirs).toBe(6);
    expect(files.get(key)).toBe("theirs 6");
    beforeSetIf = () => {
      throw new Error("Could not save agent state");
    };
    await expect(storage.set(key, "landed", onto)).rejects.toSatisfy(
      (failure) => !(failure instanceof UnsavedWrite),
    );
    beforeSetIf = () => undefined;
    await expect(
      storage.set(key, "dropped", () => false),
    ).rejects.toBeInstanceOf(StaleWrite);
  } finally {
    error.mockRestore();
  }
});
