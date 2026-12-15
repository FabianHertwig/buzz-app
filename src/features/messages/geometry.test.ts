import { expect, it, vi } from "vitest";
import {
  GEOMETRY_CACHE_LIMIT,
  geometryFor,
  geometrySignature,
} from "./geometry";
import { createRelaySession } from "../relay/session";
import { foldMessages } from "../relay/fold";
import { keypair, message } from "../relay/testing";

it("invalidates geometry for changed content, profiles, width, session, and history eviction", () => {
  const first = createRelaySession(null),
    second = createRelaySession(null);
  const a = geometryFor(first.session.channels),
    b = geometryFor(second.session.channels);
  const cache = [[100, 200], 150] as unknown as Parameters<typeof a.set>[3];
  a.set("a", "v1", 900, cache);
  expect(a.get("a", () => "v1", 900)).toBe(cache);
  expect(a.get("a", () => "v2", 900)).toBeUndefined();
  expect(a.get("a", () => "v1", 901)).toBeUndefined();
  expect(b.get("a", () => "v1", 900)).toBeUndefined();
  // Switching among a typical working set of channels retains cached geometry,
  // and cache hits refresh LRU recency before hitting GEOMETRY_CACHE_LIMIT.
  for (let i = 0; i < GEOMETRY_CACHE_LIMIT - 1; i++)
    a.set(`c${i}`, "v1", 900, cache);
  expect(a.get("a", () => "v1", 900)).toBe(cache);
  a.set("extra", "v1", 900, cache);
  expect(a.get("a", () => "v1", 900)).toBe(cache);
  expect(a.get("c0", () => "v1", 900)).toBeUndefined();
  for (let i = 0; i < GEOMETRY_CACHE_LIMIT; i++)
    a.set(`evict-${i}`, "v1", 900, cache);
  expect(a.get("a", () => "v1", 900)).toBeUndefined();
  const author = keypair();
  const rows = foldMessages("a", "relay", [message(author, "a", "hello", 20)]);
  expect(geometrySignature(rows, new Map())).not.toBe(
    geometrySignature(rows, new Map([[author.pubkey, { name: "Author" }]])),
  );
  const edited = rows.map((row) => ({ ...row, content: "edited" }));
  expect(geometrySignature(rows, new Map())).not.toBe(
    geometrySignature(edited, new Map()),
  );
  first.dispose();
  second.dispose();
});

it("retains cached geometry for large channels via compact hashed signatures", () => {
  const { session, dispose } = createRelaySession(null);
  const geometry = geometryFor(session.channels);
  const author = keypair();
  const body = "x".repeat(4000);
  const rows = foldMessages(
    "large",
    "relay",
    Array.from({ length: 100 }, (_, i) =>
      message(author, "large", `${body}-${i}`, 20 + i),
    ),
  );
  const sig = geometrySignature(rows, new Map());
  expect(sig.length).toBeLessThan(128);
  const cache = [[100, 200], 150] as unknown as Parameters<
    typeof geometry.set
  >[3];
  geometry.set("large", sig, 900, cache);
  expect(
    geometry.get("large", () => geometrySignature(rows, new Map()), 900),
  ).toBe(cache);
  dispose();
});

it("builds the signature only when a saved entry could match it", () => {
  const { session, dispose } = createRelaySession(null);
  const geometry = geometryFor(session.channels);
  const cache = [[100, 200], 150] as unknown as Parameters<
    typeof geometry.set
  >[3];
  const signature = vi.fn(() => "v1");
  expect(geometry.get("a", signature, 900)).toBeUndefined();
  geometry.set("a", "v1", 900, cache);
  expect(geometry.get("a", signature, 901)).toBeUndefined();
  expect(signature).not.toHaveBeenCalled();
  expect(geometry.get("a", signature, 900)).toBe(cache);
  expect(signature).toHaveBeenCalledOnce();
  dispose();
});

it("invalidates row geometry when resolved author or mention labels change", () => {
  const author = keypair();
  const rows = foldMessages("a", "relay", [
    message(author, "a", "hello", 20),
  ]).map((row) => ({ ...row, mentions: ["mentioned"] }));
  const names = new Map([
    [author.pubkey, "Author"],
    ["mentioned", "Mention"],
  ]);
  const resolve = (id: string, fallback: string) => names.get(id) ?? fallback;
  const original = geometrySignature(rows, new Map(), resolve);
  names.set("mentioned", "Longer mention");
  const renamedMention = geometrySignature(rows, new Map(), resolve);
  expect(renamedMention).not.toBe(original);
  names.set(author.pubkey, "Longer author");
  expect(geometrySignature(rows, new Map(), resolve)).not.toBe(renamedMention);
});

it("invalidates cached heights when the workflow owner name arrives or changes", () => {
  const signer = keypair();
  const rows = foldMessages("room", "relay", [
    message(signer, "room", "workflow", 20),
  ]).map((row) => ({ ...row, workflowOwnerId: "owner" }));
  const before = new Map();
  const after = new Map([["owner", { name: "A much longer workflow owner" }]]);
  expect(geometrySignature(rows, before)).not.toBe(
    geometrySignature(rows, after),
  );
  const resolve = (_id: string, fallback: string) => fallback;
  expect(geometrySignature(rows, before, resolve)).not.toBe(
    geometrySignature(rows, after, resolve),
  );
});
