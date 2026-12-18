import { afterEach, expect, it, vi } from "vitest";
import { createRelaySession } from "./session";
import type { LiveCallbacks } from "./live";
import { flush, keypair, scriptedTransport } from "./testing";

const viewer = keypair(),
  relay = keypair();
const owners: ReturnType<typeof createRelaySession>[] = [];
afterEach(() => {
  for (const owner of owners.splice(0)) owner.dispose();
});

it("asks again for unproven conversion lines once channels are listed, and after each reconnect", async () => {
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
  let live!: LiveCallbacks;
  const owner = createRelaySession({
    ...wire.transport,
    scope: "https://one.example",
    subscribe(callbacks) {
      live = callbacks;
      return { update() {}, retry() {}, dispose() {} };
    },
  });
  owners.push(owner);
  const details = owner.session.channelDetails;
  const epoch = () => details?.conversionProofEpoch?.();
  expect(epoch()).toBe(0);

  live.state({ status: "connected", routes: [] });
  live.established();
  await vi.waitFor(() => expect(wire.pending).toHaveLength(1));
  wire.next().respond([]);
  await vi.waitFor(() =>
    expect(owner.session.channels.list().status).toBe("ready"),
  );
  // Listed: a proof refused for want of access is worth another read.
  await vi.waitFor(() => expect(epoch()).toBeGreaterThan(0));
  await flush();
  const listed = epoch() ?? 0;

  live.state({ status: "retrying", routes: [] });
  live.state({ status: "connected", routes: [] });
  live.established();
  const roster = () =>
    wire.pending.findIndex(
      (entry) =>
        !entry.signal?.aborted && !entry.filters.some((filter) => filter["#d"]),
    );
  await vi.waitFor(() => expect(roster()).not.toBe(-1));
  wire.pending.splice(roster(), 1)[0]?.respond([]);
  await flush();
  // The list did not change, and the reconnect still asks.
  await vi.waitFor(() => expect(epoch()).toBeGreaterThan(listed));
});
