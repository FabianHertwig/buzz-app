import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  clearRegistration,
  legacyReadable,
  pendingFirstAgent,
  registrationExpired,
  registrationIntent,
  retireFirstAgent,
} from "./registration";
import * as stable from "../../../../tests/fixtures/stable-v1.0.14-registration/registration";

const ordinarySlot = (name: string) =>
  `buzz.builderlab.registration.v1:${JSON.stringify([target, "account", name])}`;
const saved = (key: string) => JSON.parse(localStorage.getItem(key) ?? "null");
const community = { community: "wss://a.example" };

const target = "https://builderlab.example/api/goose";
let failing: string | undefined;
let failingValue: string | undefined;

beforeEach(() => {
  failing = undefined;
  failingValue = undefined;
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (key === failing) throw new Error("quota");
      if (failingValue && value.includes(failingValue))
        throw new Error("quota");
      values.set(key, value);
    },
    removeItem: (key: string) => values.delete(key),
    get length() {
      return values.size;
    },
    key: (index: number) => [...values.keys()][index] ?? null,
  });
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-06T00:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
it("isolates server and name and stores only the creation intent", () => {
  const a = registrationIntent(target, "account-a", "Helper");
  expect(
    registrationIntent("https://other.example/api/goose", "account-a", "Helper")
      .key,
  ).not.toBe(a.key);
  expect(registrationIntent(target, "account-a", "Another").key).not.toBe(
    a.key,
  );
  expect(
    Object.keys(JSON.parse(localStorage.getItem(a.storageKey) ?? "{}")),
  ).toEqual(["key", "createdAt"]);
});
it("keeps first-agent requests apart by community and from an ordinary one, leaving the ordinary key as saved", () => {
  localStorage.setItem(
    `buzz.builderlab.registration.v1:${JSON.stringify([target, "account", "My agent"])}`,
    JSON.stringify({
      key: "6f1c2a4e-1b2d-4c3e-8f40-0123456789ab",
      createdAt: Date.now(),
    }),
  );
  const ordinary = registrationIntent(target, "account", "My agent");
  expect(ordinary.key).toBe("6f1c2a4e-1b2d-4c3e-8f40-0123456789ab");
  expect(() =>
    registrationIntent(target, "account", "My agent", undefined, {
      community: "wss://a.example",
    }),
  ).toThrow("still pending");
  clearRegistration(ordinary);
  const inA = registrationIntent(target, "account", "My agent", undefined, {
    community: "wss://a.example",
  });
  expect(inA.key).not.toBe(ordinary.key);
  expect(() =>
    registrationIntent(target, "account", "My agent", undefined, {
      community: "wss://b.example",
    }),
  ).toThrow("still pending");
  expect(
    registrationIntent(target, "account", "My agent", undefined, {
      community: "wss://a.example",
    }).key,
  ).toBe(inA.key);
});

it("rejects an expired key instead of silently generating another", () => {
  registrationIntent(target, "account", "Helper");
  vi.advanceTimersByTime(7 * 24 * 60 * 60 * 1000);
  expect(() => registrationIntent(target, "account", "Helper")).toThrow(
    "cannot be retried safely",
  );
});
it("refuses corrupt pending records and preserves a newer intent when clearing", () => {
  const a = registrationIntent(target, "account", "Helper");
  const b = crypto.randomUUID();
  localStorage.setItem(
    a.storageKey,
    JSON.stringify({ key: b, createdAt: Date.now() }),
  );
  clearRegistration(a);
  expect(registrationIntent(target, "account", "Helper").key).toBe(b);
  localStorage.setItem(a.storageKey, "{");
  expect(() => registrationIntent(target, "account", "Helper")).toThrow(
    "Could not read",
  );
});
it("replays the picture a pending creation was first made with", () => {
  const a = registrationIntent(target, "account", "Helper", "https://a.png");
  expect(a.picture).toBe("https://a.png");
  const replay = registrationIntent(
    target,
    "account",
    "Helper",
    "https://b.png",
  );
  expect(replay).toEqual(a);
  expect(
    registrationIntent(target, "account", "Plain").picture,
  ).toBeUndefined();
});
it("also saves a first agent's request where an ordinary one for the name is read, but never over one pending", () => {
  const first = registrationIntent(
    target,
    "account",
    "Helper",
    "https://a.png",
    community,
  );
  expect(saved(ordinarySlot("Helper"))).toEqual({
    key: first.key,
    createdAt: first.createdAt,
    picture: "https://a.png",
  });
  expect(saved(ordinarySlot("Helper")).key).toBe(first.key);

  const ordinary = registrationIntent(target, "account", "Kept");
  expect(() =>
    registrationIntent(target, "account", "Kept", undefined, community),
  ).toThrow("still pending");
  expect(saved(ordinarySlot("Kept")).key).toBe(ordinary.key);

  localStorage.setItem(ordinarySlot("Stale"), "{");
  const replaced = registrationIntent(
    target,
    "account",
    "Stale",
    undefined,
    community,
  );
  expect(saved(ordinarySlot("Stale")).key).toBe(replaced.key);
});
it("clears a first agent's request from the ordinary slot only while it holds its key", () => {
  const mirrored = registrationIntent(
    target,
    "account",
    "Helper",
    undefined,
    community,
  );
  expect(saved(ordinarySlot("Helper")).key).toBe(mirrored.key);
  clearRegistration(mirrored);
  expect(localStorage.getItem(ordinarySlot("Helper"))).toBeNull();

  const first = registrationIntent(
    target,
    "account",
    "Helper",
    undefined,
    community,
  );
  const other = {
    key: "6f1c2a4e-1b2d-4c3e-8f40-0123456789ab",
    createdAt: Date.now(),
  };
  localStorage.setItem(ordinarySlot("Helper"), JSON.stringify(other));
  clearRegistration(first);
  expect(localStorage.getItem(first.storageKey)).toBeNull();
  expect(saved(ordinarySlot("Helper"))).toEqual(other);
});

const stableCompletes = (name: string) => {
  const ordinary = registrationIntent(target, "account", name);
  localStorage.removeItem(ordinary.storageKey);
};
it("recovers a first agent's request only for the community that made it", () => {
  registrationIntent(target, "account", "Helper", undefined, community);
  expect(
    pendingFirstAgent(target, "account", "Helper", community.community),
  ).toEqual(community);
  expect(
    pendingFirstAgent(target, "account", "Helper", "wss://b.example"),
  ).toBeUndefined();
});
it("retires a first agent's request that the Stable build took to completion through its copy, and keeps one it did not", () => {
  const finished = registrationIntent(
    target,
    "account",
    "Helper",
    undefined,
    community,
  );
  const kept = registrationIntent(
    target,
    "account",
    "Other",
    undefined,
    community,
  );
  stableCompletes("Helper");
  expect(
    pendingFirstAgent(target, "account", "Helper", community.community),
  ).toBeUndefined();
  expect(localStorage.getItem(finished.storageKey)).toBeNull();
  expect(registrationIntent(target, "account", "Helper").key).not.toBe(
    finished.key,
  );
  expect(
    pendingFirstAgent(target, "account", "Other", community.community),
  ).toEqual(community);
  expect(localStorage.getItem(kept.storageKey)).not.toBeNull();
});

it("retires an adopted first agent's request and its ordinary copy after the replay window, so the name creates again", () => {
  const adopted = registrationIntent(
    target,
    "account",
    "Helper",
    undefined,
    community,
  );
  vi.setSystemTime(new Date("2026-10-14T00:00:00Z"));

  retireFirstAgent(target, "account", community.community);

  expect(localStorage.getItem(adopted.storageKey)).toBeNull();
  expect(localStorage.getItem(ordinarySlot("Helper"))).toBeNull();
  expect(registrationIntent(target, "account", "Helper").key).not.toBe(
    adopted.key,
  );
});

it("treats a request saved with the clock ahead as too old to replay, as an ordinary pending one is", () => {
  const ahead = {
    storageKey: ordinarySlot("Helper"),
    key: crypto.randomUUID(),
  };
  expect(
    registrationExpired({ ...ahead, createdAt: Date.now() + 60_000 }),
  ).toBe(true);
  localStorage.setItem(
    ahead.storageKey,
    JSON.stringify({ key: ahead.key, createdAt: Date.now() + 60_000 }),
  );
  expect(registrationExpired(ahead)).toBe(true);
  expect(registrationExpired({ ...ahead, createdAt: Date.now() })).toBe(false);
});

const firstAgentRecords = () =>
  [...Array(localStorage.length).keys()]
    .map((index) => localStorage.key(index) ?? "")
    .filter((key) => key.includes("first-agent"));

it("won't send a first agent's request without a saved copy for the Stable build, keeping the request and repairing the copy on retry with the same key", () => {
  failing = ordinarySlot("Helper");
  expect(() =>
    registrationIntent(target, "account", "Helper", undefined, community),
  ).toThrow("older version");
  const [record] = firstAgentRecords();
  const original = saved(record ?? "").key;
  expect(saved(ordinarySlot("Helper"))).toBeNull();

  failing = undefined;
  const retried = registrationIntent(
    target,
    "account",
    "Helper",
    undefined,
    community,
  );
  expect(retried.key).toBe(original);
  expect(saved(ordinarySlot("Helper")).key).toBe(original);
});

it("defers a first agent's request while another request holds the ordinary slot, leaving both recoverable", () => {
  const ordinary = registrationIntent(target, "account", "Helper");
  expect(() =>
    registrationIntent(target, "account", "Helper", undefined, community),
  ).toThrow("still pending");
  expect(saved(ordinarySlot("Helper")).key).toBe(ordinary.key);
  expect(firstAgentRecords()).toHaveLength(1);
  clearRegistration(ordinary);
  const first = registrationIntent(
    target,
    "account",
    "Helper",
    undefined,
    community,
  );
  expect(saved(ordinarySlot("Helper")).key).toBe(first.key);
});

it("points a saved first-agent setup at the copy the Stable build replays, so its completion retires that record", () => {
  const first = registrationIntent(
    target,
    "account",
    "Helper",
    undefined,
    community,
  );
  const pointer = legacyReadable(first);
  expect(pointer.storageKey).toBe(ordinarySlot("Helper"));
  expect(pointer.key).toBe(first.key);
  stable.clearRegistration(pointer);
  expect(saved(ordinarySlot("Helper"))).toBeNull();
});

it("completes in the Stable build by key alone: a different request's copy is left", () => {
  const first = registrationIntent(
    target,
    "account",
    "Helper",
    undefined,
    community,
  );
  const pointer = legacyReadable(first);
  localStorage.setItem(
    ordinarySlot("Helper"),
    JSON.stringify({
      key: "6f1c2a4e-1b2d-4c3e-8f40-0123456789ab",
      createdAt: Date.now(),
    }),
  );
  stable.clearRegistration(pointer);
  expect(saved(ordinarySlot("Helper")).key).toBe(
    "6f1c2a4e-1b2d-4c3e-8f40-0123456789ab",
  );
});

it("completes in this build by removing only its own request's records", () => {
  const first = registrationIntent(
    target,
    "account",
    "Helper",
    undefined,
    community,
  );
  const other = registrationIntent(
    target,
    "account",
    "Other",
    undefined,
    community,
  );
  clearRegistration(legacyReadable(first));
  expect(saved(ordinarySlot("Helper"))).toBeNull();
  expect(localStorage.getItem(first.storageKey)).toBeNull();
  expect(saved(ordinarySlot("Other")).key).toBe(other.key);
  expect(localStorage.getItem(other.storageKey)).not.toBeNull();

  const again = registrationIntent(
    target,
    "account",
    "Helper",
    undefined,
    community,
  );
  stable.clearRegistration(
    stable.registrationIntent(target, "account", "Helper"),
  );
  const newer = stable.registrationIntent(target, "account", "Helper");
  clearRegistration(again);
  expect(saved(ordinarySlot("Helper")).key).toBe(newer.key);
});

it("counts the copy as saved only once it is tracked as the request's, keeping the request and its key until it is", () => {
  failingValue = '"mirrored":true';
  expect(() =>
    registrationIntent(target, "account", "Helper", undefined, community),
  ).toThrow("older version");
  const [record] = firstAgentRecords();
  const original = saved(record ?? "").key;
  expect(saved(record ?? "").mirrored).toBeUndefined();

  failingValue = undefined;
  const retried = registrationIntent(
    target,
    "account",
    "Helper",
    undefined,
    community,
  );
  expect(retried.key).toBe(original);
  expect(saved(record ?? "").mirrored).toBe(true);
  stableCompletes("Helper");
  expect(
    pendingFirstAgent(target, "account", "Helper", community.community),
  ).toBeUndefined();
});
