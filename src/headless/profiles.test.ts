// @vitest-environment node
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { expect, it, vi } from "vitest";
import { AgentStore } from "./agent-store";
import type { PairedBatch } from "./pairing-payload";
import { acceptBatch } from "./profiles";

const owner = "a".repeat(64);
const batch = (): PairedBatch => ({
  owner,
  agents: ["One", "Two", "Three"].map((name) => {
    const secret = generateSecretKey();
    return {
      pubkey: getPublicKey(secret),
      secret,
      auth: ["auth", owner, "", "sig"],
      name,
      tool: "buzz.goose/goose",
    };
  }),
});
/** A relay that accepts every profile but `refused`'s. */
const relay = (refused?: string) =>
  vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const event = JSON.parse(String(init?.body)) as { pubkey: string };
    const accepted = event.pubkey !== refused;
    return new Response(
      JSON.stringify({ accepted, message: accepted ? "" : "blocked" }),
    );
  }) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
const store = async () =>
  new AgentStore(await mkdtemp(join(tmpdir(), "profiles-")));

it("test_every_profile_accepted_keeps_the_batch", async () => {
  const agents = await store();
  const paired = batch();
  const fetcher = relay();
  await acceptBatch(paired, agents, "https://relay.test", fetcher);
  expect((await agents.list()).length).toBe(3);
  expect(fetcher).toHaveBeenCalledTimes(3);
  const [url, init] = fetcher.mock.calls[0] as [string, RequestInit];
  expect(url).toBe("https://relay.test/events");
  const profile = JSON.parse(String(init.body));
  expect(profile.kind).toBe(0);
  expect(profile.tags).toEqual([["auth", owner, "", "sig"]]);
  expect(JSON.parse(profile.content)).toEqual({ name: "One" });
});

it("test_one_refused_profile_removes_the_whole_batch", async () => {
  const agents = await store();
  const paired = batch();
  await expect(
    acceptBatch(
      paired,
      agents,
      "https://relay.test",
      relay(paired.agents[1]?.pubkey),
    ),
  ).rejects.toThrow("refused Two's profile: blocked");
  expect(await agents.list()).toEqual([]);
});
