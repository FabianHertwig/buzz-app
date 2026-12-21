import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";
import { byteSize } from "./budget";
import { DiscoveryState } from "./discovery";
import { keypair, metadata, roster } from "./testing";

it("retains evidence by bytes and reclaims the space of replaced and cleared records", () => {
  const viewer = keypair(),
    relay = keypair();
  const first = roster(relay, "a", [viewer.pubkey]);
  const next = roster(relay, "a", [viewer.pubkey], first.created_at + 1);
  const other = roster(relay, "b", [viewer.pubkey]);
  const state = new DiscoveryState(
    viewer.pubkey,
    relay.pubkey,
    byteSize(first) + byteSize(other),
  );
  expect(state.accept(first, true)).toBe(true);
  expect(state.accept(next, true)).toBe(true);
  expect(state.accept(other, true)).toBe(true);
  expect(state.accept(roster(relay, "c", [viewer.pubkey]))).toBe(false);
  state.clearCached();
  expect(state.accept(first)).toBe(true);
  expect(state.accept(other)).toBe(true);
  expect(state.canParticipate("a")).toBe(true);
});

it("releases replaced metadata and its summary while the omitted roster is retained", async () => {
  setFlagsFromString("--expose-gc");
  const collect = runInNewContext("gc") as () => void;
  const viewer = keypair(),
    relay = keypair();
  const state = new DiscoveryState(viewer.pubkey, relay.pubkey);
  const membership = roster(relay, "a", [viewer.pubkey]);
  state.accept(membership);
  const replaced = (() => {
    const event = metadata(relay, "a", "Old", 1, [["private"]]);
    state.accept(event);
    const summary = state.get("a");
    if (!summary) throw new Error("Expected a summary for the joined channel");
    return { event: new WeakRef(event), summary: new WeakRef(summary) };
  })();

  state.retain(new Set(), state.rosterVersions());
  expect(state.accept(metadata(relay, "a", "New", 2, [["private"]]))).toBe(
    true,
  );
  expect(state.get("a")).toBeUndefined();
  expect(state.rosterVersions().get("a")).toBe(membership);

  await new Promise<void>((resolve) => setImmediate(resolve));
  collect();
  expect(replaced.event.deref()).toBeUndefined();
  expect(replaced.summary.deref()).toBeUndefined();

  state.retain(new Set(["a"]), state.rosterVersions());
  expect(state.get("a")?.name).toBe("New");
});

it("fails closed when a larger signed roster cannot fit and cannot regrant with its old version", () => {
  const viewer = keypair(),
    relay = keypair();
  const first = roster(relay, "a", [viewer.pubkey]);
  const state = new DiscoveryState(
    viewer.pubkey,
    relay.pubkey,
    byteSize(first),
  );
  state.accept(first);
  const intermediate = roster(
    relay,
    "a",
    [viewer.pubkey],
    first.created_at + 1,
  );
  const replacement = roster(
    relay,
    "a",
    Array.from({ length: 10 }, () => relay.pubkey),
    first.created_at + 2,
  );
  expect(state.accept(replacement)).toBe(false);
  expect(state.canAccess("a")).toBe(false);
  expect(state.accept(first)).toBe(false);
  expect(state.accept(intermediate)).toBe(false);
  expect(state.canParticipate("a")).toBe(false);
  expect(state.overflowRevision).toBe(1);
});

it("keeps stale public resolution behind rejected private metadata and permits fresh public recovery", () => {
  const viewer = keypair(),
    relay = keypair();
  const first = metadata(relay, "a", "A", 1, [["public"]]);
  const state = new DiscoveryState(
    viewer.pubkey,
    relay.pubkey,
    byteSize(first),
  );
  state.accept(first);
  expect(
    state.accept(
      metadata(relay, "a", "A longer private name", 2, [["private"]]),
    ),
  ).toBe(false);
  expect(state.resumeAccepted("a", [first])).toBe(false);
  expect(state.accept(first)).toBe(false);
  expect(state.canAccess("a")).toBe(false);
  expect(state.get("a")).toBeUndefined();
  const current = metadata(relay, "a", "A", 3, [["public"]]);
  // Taking the fresh public version is itself what restores reading.
  expect(state.accept(current)).toBe(true);
  expect(state.resumeAccepted("a", [current])).toBe(false);
  expect(state.get("a")).toMatchObject({ readOnly: true });
  state.deny("a");
  expect(state.resumeAccepted("a", [current])).toBe(true);
  expect(state.get("a")).toMatchObject({ readOnly: true });
});

it("keeps only the version of a roster it refused for room, not the roster", async () => {
  setFlagsFromString("--expose-gc");
  const collect = runInNewContext("gc") as () => void;
  const viewer = keypair(),
    relay = keypair();
  const first = roster(relay, "a", [viewer.pubkey]);
  const state = new DiscoveryState(
    viewer.pubkey,
    relay.pubkey,
    byteSize(first),
    true,
  );
  expect(state.accept(first)).toBe(true);
  const refused = (() => {
    const big = roster(
      relay,
      "a",
      Array.from({ length: 10 }, () => relay.pubkey),
      first.created_at + 5,
    );
    expect(state.accept(big)).toBe(false);
    return { event: new WeakRef(big), version: big };
  })();
  const version = {
    id: refused.version.id,
    created_at: refused.version.created_at,
  };
  (refused as { version?: unknown }).version = undefined;
  expect(state.membership("a").status).toBe("transition");

  await new Promise<void>((resolve) => setImmediate(resolve));
  collect();
  // The refusal is remembered as a version, outside the byte budget, so the
  // refused body must not be what is remembered.
  expect(refused.event.deref()).toBeUndefined();
  const records = (
    state as unknown as { refused: Map<string, { roster?: object }> }
  ).refused;
  expect(records.get("a")?.roster).toEqual(version);

  // A list discovery takes, at least as new, ends the refusal and its record.
  expect(
    state.accept(roster(relay, "a", [viewer.pubkey], first.created_at + 9)),
  ).toBe(true);
  expect(records.size).toBe(0);
  expect(state.membership("a").status).not.toBe("transition");
});
