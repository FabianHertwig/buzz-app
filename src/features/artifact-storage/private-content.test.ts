import { Context } from "@deepseek-ai/cordis";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { finalizeEvent, generateSecretKey } from "nostr-tools";
import { afterEach, assert, expect, it, vi } from "vitest";
import { issuedOwner } from "../../plugins/provenance";
import { ArtifactStorageService } from "./service";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), isTauri: vi.fn() }));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

const id = "04737c81-e5e8-4412-bb47-f446813cfeba";
const channelId = "9b353519-f4fe-4757-aef4-bec6cc0ae54c";
const type = "example.saved_filter-v1";
const event = finalizeEvent(
  {
    kind: 45010,
    created_at: 1_700_000_000,
    content: "ciphertext",
    tags: [
      ["ar", "1"],
      ["d", id],
      ["h", channelId],
      ["type", type],
      ["title", "Private configuration"],
      ["op", "create"],
    ],
  },
  generateSecretKey(),
);
const signal = new AbortController().signal;

function fixture() {
  vi.stubGlobal("navigator", { platform: "MacIntel" });
  const root = new Context();
  const snapshot = {
    viewer: event.pubkey,
    selected: "wss://Relay.example.org/",
  };
  const listeners = new Set<() => void>();
  root.provide("communityReader", {
    snapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  new ArtifactStorageService(root);
  const open = (issued = true) => {
    const owner = { id: "example.search", revision: "one" };
    return root
      .extend({ pluginOwner: issued ? issuedOwner(owner) : owner })
      .artifactStorage.open({
        name: "filters",
        type,
        version: 1,
        project: () => [],
      });
  };
  return { open, snapshot, listeners, dispose: () => root.fiber.dispose() };
}

it("offers private content only to issued plugin scopes on native hosts", async () => {
  const { open, dispose } = fixture();
  expect(open().privateContentV1).toBeUndefined();
  vi.mocked(isTauri).mockReturnValue(true);
  expect(open(false).privateContentV1).toBeUndefined();
  const {
    privateContentV1: codec,
    scope: { partition },
  } = open();
  assert(codec);
  const input = {
    partition,
    id,
    channelId,
    type,
    prev: null,
    content: "private",
  };
  expect(partition).toBe(`https://relay.example.org:${event.pubkey}`);
  await expect(
    codec.seal({ ...input, type: "example.other" }, signal),
  ).rejects.toThrow();
  await expect(
    codec.seal({ ...input, content: "🚀".repeat(12289) }, signal),
  ).rejects.toThrow();
  await expect(
    codec.read({ partition: "other", event }, signal),
  ).rejects.toThrow();
  // A copied verification marker is no proof after mutation.
  await expect(
    codec.read({ partition, event: { ...event, created_at: 1 } }, signal),
  ).rejects.toThrow();
  expect(invoke).not.toHaveBeenCalled();
  vi.mocked(invoke)
    .mockResolvedValueOnce("ciphertext")
    .mockRejectedValueOnce(new Error("sensitive input"));
  await expect(codec.seal(input, signal)).resolves.toBe("ciphertext");
  expect(invoke).toHaveBeenCalledWith("relay_private_artifact_content", {
    scope: {
      viewer: event.pubkey,
      community: "https://relay.example.org",
      plugin: "example.search",
      collection: "filters",
      type,
    },
    operation: {
      action: "seal",
      channelId,
      id,
      prev: null,
      content: "private",
    },
  });
  await expect(codec.read({ partition, event }, signal)).rejects.not.toThrow(
    "sensitive input",
  );
  await dispose();
});

it("discards pending private results on abort, scope loss, close or disposal", async () => {
  const { open, snapshot, listeners, dispose } = fixture();
  vi.mocked(isTauri).mockReturnValue(true);
  vi.mocked(invoke).mockReturnValue(new Promise(() => {}));
  const handle = open();
  const codec = handle.privateContentV1;
  assert(codec);
  const partition = handle.scope.partition;
  const controller = new AbortController();
  const pending = codec.read({ partition, event }, controller.signal);
  controller.abort("private");
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  const sealing = codec.seal(
    { partition, id, type, channelId, prev: null, content: "private" },
    signal,
  );
  handle.close();
  await expect(sealing).rejects.toMatchObject({ name: "AbortError" });
  const next = open().privateContentV1;
  assert(next);
  vi.mocked(invoke).mockResolvedValueOnce("private");
  const late = next.read({ partition, event }, signal);
  snapshot.viewer = "other";
  await expect(late).rejects.toThrow();
  for (const listener of listeners) listener();
  snapshot.viewer = event.pubkey;
  await expect(next.read({ partition, event }, signal)).rejects.toMatchObject({
    name: "AbortError",
  });
  const last = open().privateContentV1;
  assert(last);
  const closing = expect(
    last.read({ partition, event }, signal),
  ).rejects.toMatchObject({ name: "AbortError" });
  await dispose();
  await closing;
});
