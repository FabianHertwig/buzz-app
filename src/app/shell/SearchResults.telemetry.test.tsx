// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { createRef } from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { localAgentsFixture } from "../../features/agents/local-testing";
import { createRelaySession } from "../../features/relay/session";
import {
  keypair,
  message,
  metadata,
  roster,
  scriptedTransport,
} from "../../features/relay/testing";
import { telemetryEmitter } from "../../features/telemetry/emitter";
import type { SearchEvent } from "../../features/telemetry/search-events";
import { SearchResults } from "./SearchResults";

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
});

it("does not assign a replacement evaluation's relay source/rank to rows still held from the prior attempt", async () => {
  const viewer = keypair(),
    relay = keypair(),
    agent = keypair();
  const origin = "https://relay.example.test";
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
  const controls = localAgentsFixture();
  const discovery = [
    metadata(relay, "crew", "crew"),
    roster(relay, "crew", [viewer.pubkey]),
  ];
  const owner = createRelaySession(
    {
      ...wire.transport,
      scope: origin,
      query(filters, signal) {
        return filters.some((filter) => !!filter.search)
          ? wire.transport.query(filters, signal)
          : Promise.resolve(
              discovery.filter((event) =>
                filters.some((filter) => filter.kinds?.includes(event.kind)),
              ),
            );
      },
    },
    { agentChoices: controls },
  );
  const events: SearchEvent[] = [];
  const stop = telemetryEmitter.subscribe(
    "search",
    (event) => events.push(event),
    { communities: [origin] },
  );
  try {
    owner.session.channels.ensureList();
    await waitFor(() =>
      expect(owner.session.channels.get?.("crew")).toBeDefined(),
    );
    render(
      <SearchResults
        session={owner.session}
        community={origin}
        query="from:me needle"
        onQueryChange={() => {}}
        input={createRef()}
        pages={[]}
        openNewMessage={() => {}}
        openConversation={() => {}}
      />,
    );
    await waitFor(() => expect(wire.pending).toHaveLength(1));
    const first = wire.next();
    const hit = message(
      viewer,
      "crew",
      "needle from original attempt",
      1700000000,
    );
    await act(async () => first.respond([hit]));
    await screen.findByRole("option", { name: /needle from original attempt/ });
    await waitFor(() =>
      expect(
        events.some(
          (event) =>
            event.type === "resultsUpdated" &&
            event.attempt === 1 &&
            event.groups.some((group) =>
              group.results.some(
                (row) =>
                  row.eventId === hit.id &&
                  row.relayRank === 1 &&
                  row.source === "relay",
              ),
            ),
        ),
      ).toBe(true),
    );
    act(() =>
      controls.set({
        agents: [
          {
            pubkey: agent.pubkey,
            name: "Loaded agent",
            relayUrl: origin,
            owner: viewer.pubkey,
          },
        ],
      }),
    );
    await waitFor(() => expect(wire.pending).toHaveLength(1));
    // The second response is still withheld: the visible hit belongs to attempt 1.
    expect(
      screen.getByRole("option", { name: /needle from original attempt/ }),
    ).toBeVisible();
    await waitFor(() =>
      expect(
        events.some(
          (event) =>
            event.type === "resultsUpdated" &&
            event.attempt === 2 &&
            event.groups.some((group) =>
              group.results.some(
                (row) =>
                  row.eventId === hit.id &&
                  row.relayRank === null &&
                  row.source === "unknown",
              ),
            ),
        ),
      ).toBe(true),
    );
    const second = wire.next();
    await act(async () => second.respond([hit]));
    await waitFor(() =>
      expect(
        events.some(
          (event) =>
            event.type === "resultsUpdated" &&
            event.attempt === 2 &&
            event.groups.some((group) =>
              group.results.some(
                (row) =>
                  row.eventId === hit.id &&
                  row.relayRank === 1 &&
                  row.source === "relay",
              ),
            ),
        ),
      ).toBe(true),
    );
  } finally {
    stop();
    cleanup();
    owner.dispose();
  }
});
