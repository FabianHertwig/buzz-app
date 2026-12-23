import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HostRequest, HostResponse } from "../../../features/host/service";
import { createTestSession } from "../test-helpers";
import { createConnectionsClient } from "./client";
import {
  createConnectionsStore,
  FAILURE_BACKOFF_MS,
  MIN_GAP_MS,
  RECONNECT_WAIT_MS,
} from "./store";

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("VITE_BUZZ_BUILDERLAB_URL", "https://builderlab.example");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const listed = (extensions: unknown[]): HostResponse => ({
  status: 200,
  headers: {},
  body: JSON.stringify({ extensions }),
});
const EXPIRED = listed([{ name: "block-sts", previously_connected: true }]);
const CONNECTED = listed([
  { name: "block-sts", expires_at_epoch_s: String(4_000_000_000) },
]);
const FAILED: HostResponse = { status: 503, headers: {}, body: "" };
const LIMITED: HostResponse = { status: 429, headers: {}, body: "" };

async function fixture(first = EXPIRED) {
  const request = vi.fn(
    async (_input: HostRequest): Promise<HostResponse> => EXPIRED,
  );
  request.mockResolvedValueOnce(first);
  const session = createTestSession(
    async () => ({
      revision: "secret",
      account: {
        subject: "user",
        email: "a@example.com",
        canUseRemoteAgents: false,
        canUseBuilderlabDecisions: false,
        canUseHostedTranscription: false,
      },
    }),
    undefined,
    {
      // The session's own account re-reads answer apart, so only list reads count.
      request: async (input) =>
        input.url.endsWith("/list-oauth-extensions")
          ? request(input)
          : { status: 200, headers: {}, body: "{}" },
    },
  );
  await session.signIn();
  const store = createConnectionsStore(
    createConnectionsClient(session),
    session,
  );
  await vi.waitFor(() =>
    expect(
      store.snapshot().connections ?? store.snapshot().error,
    ).toBeDefined(),
  );
  request.mockClear();
  return { request, store };
}

it("spaces out re-reads nobody asked for, but not Try again", async () => {
  const { request, store } = await fixture();
  await store.revalidate();
  expect(request).not.toHaveBeenCalled();
  await store.refresh();
  expect(request).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(MIN_GAP_MS);
  await store.revalidate();
  expect(request).toHaveBeenCalledTimes(2);
  store.dispose();
});

it("backs off after a failed read, doubling each time", async () => {
  // waitFor in the fixture advances fake time a little, so keep a margin.
  const margin = 1_000;
  const { request, store } = await fixture(FAILED);
  await vi.advanceTimersByTimeAsync(FAILURE_BACKOFF_MS - margin);
  await store.revalidate();
  expect(request).not.toHaveBeenCalled();
  request.mockResolvedValueOnce(FAILED);
  await vi.advanceTimersByTimeAsync(margin);
  await store.revalidate();
  expect(request).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(FAILURE_BACKOFF_MS * 2 - margin);
  await store.revalidate();
  expect(request).toHaveBeenCalledTimes(1);
  store.dispose();
});

it("checks after a reconnect at widening intervals until it lands", async () => {
  const { request, store } = await fixture();
  store.awaitReconnect("block-sts");
  await vi.advanceTimersByTimeAsync(3_000 + 5_000);
  expect(request).toHaveBeenCalledTimes(2);
  request.mockResolvedValue(CONNECTED);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(store.snapshot().connections?.[0]?.expired).toBe(false);
  await vi.advanceTimersByTimeAsync(RECONNECT_WAIT_MS);
  expect(request).toHaveBeenCalledTimes(3);
  store.dispose();
});

it("stops checking for a reconnect that never lands", async () => {
  const { request, store } = await fixture();
  store.awaitReconnect("block-sts");
  await vi.advanceTimersByTimeAsync(RECONNECT_WAIT_MS * 2);
  expect(request.mock.calls.length).toBeLessThanOrEqual(9);
  const calls = request.mock.calls.length;
  await vi.advanceTimersByTimeAsync(RECONNECT_WAIT_MS);
  expect(request).toHaveBeenCalledTimes(calls);
  store.dispose();
});

it("keeps checking after a reconnect when one check fails", async () => {
  const { request, store } = await fixture();
  request.mockResolvedValueOnce(FAILED).mockResolvedValue(CONNECTED);
  store.awaitReconnect("block-sts");
  await vi.advanceTimersByTimeAsync(3_000 + 5_000);
  expect(request).toHaveBeenCalledTimes(2);
  expect(store.snapshot().connections?.[0]?.expired).toBe(false);
  store.dispose();
});

it("stops reconnect checks while the service rate-limits them", async () => {
  const { request, store } = await fixture();
  request.mockResolvedValue(LIMITED);
  store.awaitReconnect("block-sts");
  await vi.advanceTimersByTimeAsync(RECONNECT_WAIT_MS);
  expect(request).toHaveBeenCalledTimes(1);
  store.dispose();
});

it("skips reconnect checks while the window is hidden", async () => {
  const { request, store } = await fixture();
  vi.stubGlobal("document", { visibilityState: "hidden" });
  try {
    store.awaitReconnect("block-sts");
    await vi.advanceTimersByTimeAsync(RECONNECT_WAIT_MS);
    expect(request).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    store.dispose();
  }
});

it("leaves background re-reads alone when reconnect checks fail", async () => {
  const { request, store } = await fixture();
  request.mockResolvedValue(FAILED);
  store.awaitReconnect("block-sts");
  await vi.advanceTimersByTimeAsync(RECONNECT_WAIT_MS);
  const calls = request.mock.calls.length;
  expect(calls).toBeGreaterThan(1);
  await store.revalidate();
  expect(request).toHaveBeenCalledTimes(calls + 1);
  store.dispose();
});
