import { afterEach, describe, expect, it, vi } from "vitest";

const sessions = vi.hoisted(() => [] as unknown[]);

vi.mock("../features/relay/transport", () => ({
  connectSignedTransport: vi.fn(async () => ({ viewer: "a".repeat(64) })),
}));
vi.mock("../features/relay/session", () => ({
  createRelaySession: (transport: unknown) => {
    sessions.push(transport);
    return { session: {}, restore: async () => {}, dispose: () => {} };
  },
}));

import { connectAgent } from "./agent-connection";
import type { Signer } from "../features/relay/transport";

afterEach(() => {
  sessions.length = 0;
  vi.unstubAllGlobals();
});

function relayAdvertising(info: Record<string, unknown>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ self: "b".repeat(64), ...info })),
  );
}

describe("connectAgent", () => {
  it("test_relay_with_channel_labels_exposes_channel_identity", async () => {
    relayAdvertising({
      supported_extensions: ["nip-cl", "buzz-search-sort"],
      artifacts: { sync: { version: 1 } },
    });
    await connectAgent({} as Signer, "https://relay.example");
    expect(sessions[0]).toMatchObject({
      channelIdentity: true,
      searchSort: true,
      artifactSync: true,
      archiveAuthority: "b".repeat(64),
    });
  });

  it("test_relay_without_extensions_leaves_capabilities_off", async () => {
    relayAdvertising({});
    await connectAgent({} as Signer, "https://relay.example");
    expect(sessions[0]).not.toHaveProperty("channelIdentity");
    expect(sessions[0]).not.toHaveProperty("artifactSync");
  });
});
