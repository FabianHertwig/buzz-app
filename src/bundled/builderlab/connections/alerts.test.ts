import { Context } from "@deepseek-ai/cordis";
import { afterEach, expect, it, vi } from "vitest";
import { memoryStorage } from "../../../features/agents/test-fakes";
import { provideNavigation } from "../../../features/navigation/service";
import type { NotificationPlatform } from "../../../features/notifications/platform";
import { createNotificationPreferences } from "../../../features/notifications/preferences";
import {
  type NotificationInput,
  NotificationsService,
} from "../../../features/notifications/service";
import type { OpenTarget } from "../../../features/navigation/targets";
import { PluginRuntime } from "../../../plugins/runtime";
import { startConnectionAlerts } from "./alerts";
import type { Connection } from "./client";

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;
const target: OpenTarget = { version: 1, kind: "settings" };
const contexts: Context[] = [];
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose();
});

function fakeStore(connections: readonly Connection[]) {
  let state = { connections, loading: false };
  const listeners = new Set<() => void>();
  return {
    snapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    revalidate: vi.fn(async () => {}),
    set(next: readonly Connection[]) {
      state = { connections: next, loading: false };
      for (const listener of listeners) listener();
    },
  };
}

function start(
  store: ReturnType<typeof fakeStore>,
  {
    storage = memoryStorage(),
    account = "user",
    now = () => NOW,
    submit = vi.fn(async (_input: NotificationInput) => true),
  }: {
    storage?: Storage;
    account?: string | (() => string | undefined);
    now?: () => number;
    submit?: (input: NotificationInput) => Promise<boolean>;
  } = {},
) {
  const stop = startConnectionAlerts({
    store,
    account: typeof account === "function" ? account : () => account,
    submit,
    target,
    storage,
    now,
  });
  return { submit, stop };
}
const titles = (submit: (input: NotificationInput) => Promise<boolean>) =>
  vi.mocked(submit).mock.calls.map(([input]) => input.title);
const settle = () => new Promise((resolve) => setTimeout(resolve));

it("alerts once when a connection ends, not before, across restarts", async () => {
  const storage = memoryStorage();
  const expiresAt = NOW + 2 * DAY + 1;
  const store = fakeStore([
    { name: "google-calendar", expiresAt, expired: false },
    { name: "slack", expired: false },
  ]);
  let now = NOW;
  const first = start(store, { storage, now: () => now });
  await settle();
  expect(first.submit).not.toHaveBeenCalled();

  // The end passes, then the service drops the sign-in and its time.
  now = expiresAt + 1;
  store.set([{ name: "google-calendar", expiresAt, expired: false }]);
  await settle();
  store.set([{ name: "google-calendar", expired: true }]);
  await settle();
  expect(titles(first.submit)).toEqual(["Google Calendar connection expired"]);
  first.stop();

  const restarted = start(store, { storage, now: () => now });
  await settle();
  expect(restarted.submit).not.toHaveBeenCalled();
  restarted.stop();
});

it("offers an alert again when the host did not deliver it", async () => {
  const submit = vi
    .fn<() => Promise<boolean>>()
    .mockResolvedValueOnce(false)
    .mockResolvedValue(true);
  const store = fakeStore([{ name: "jira", expired: true }]);
  const { stop } = start(store, { submit });
  await settle();
  store.set([...store.snapshot().connections]);
  await settle();
  store.set([...store.snapshot().connections]);
  await settle();
  expect(submit).toHaveBeenCalledTimes(2);
  stop();
});

it("keeps each account's shown alerts apart", async () => {
  const storage = memoryStorage();
  const store = fakeStore([{ name: "jira", expired: true }]);
  const calls = [];
  for (const account of ["a", "b", "a"]) {
    const { submit, stop } = start(store, { storage, account });
    await settle();
    calls.push(vi.mocked(submit).mock.calls.length);
    stop();
  }
  expect(calls).toEqual([1, 1, 0]);
});

it("re-reads the list hourly until stopped", () => {
  vi.useFakeTimers();
  try {
    const store = fakeStore([]);
    const { stop } = start(store);
    vi.advanceTimersByTime(60 * 60 * 1000);
    expect(store.revalidate).toHaveBeenCalledTimes(1);
    stop();
    vi.advanceTimersByTime(60 * 60 * 1000);
    expect(store.revalidate).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

/** The host's real notification service, as it admits, holds and drops
 * plugin alerts. */
function hostNotifications() {
  const ctx = new Context();
  contexts.push(ctx);
  const runtime = new PluginRuntime(ctx, async () => ({ apply() {} }));
  ctx.effect(() => () => runtime.dispose());
  const values = new Map<string, string>();
  const preferences = createNotificationPreferences({
    localStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    },
    addEventListener() {},
    removeEventListener() {},
  } as unknown as Window);
  const shown: string[] = [];
  const platform: NotificationPlatform = {
    label: "Test",
    permission: vi.fn(async () => "granted" as const),
    requestPermission: vi.fn(async () => "granted" as const),
    show: vi.fn(async (item) => void shown.push(item.title)),
    dispose: vi.fn(),
  };
  const service = new NotificationsService(
    ctx,
    provideNavigation(ctx).navigation,
    platform,
    preferences,
    undefined,
    () => {},
    () => true,
  );
  service.selectViewer("a".repeat(64));
  return {
    shown,
    submit: (input: NotificationInput) =>
      service.admit(
        "connections",
        "Builderlab connections",
        input,
        () => true,
        input.eligible,
      ),
  };
}

it("drops an accepted alert when the account changes before it shows", async () => {
  const host = hostNotifications();
  let account: string | undefined = "a";
  const { stop } = start(fakeStore([{ name: "jira", expired: true }]), {
    account: () => account,
    submit: host.submit,
  });
  account = undefined;
  await vi.waitFor(() => expect(host.shown).toEqual([]));
  await settle();
  expect(host.shown).toEqual([]);
  stop();
});

it("alerts each account for the same connection", async () => {
  const host = hostNotifications();
  const storage = memoryStorage();
  const store = fakeStore([{ name: "jira", expired: true }]);
  let account = "a";
  const { stop } = start(store, {
    storage,
    account: () => account,
    submit: host.submit,
  });
  await vi.waitFor(() => expect(host.shown).toHaveLength(1));
  account = "b";
  store.set([...store.snapshot().connections]);
  await vi.waitFor(() => expect(host.shown).toHaveLength(2));
  stop();
});
