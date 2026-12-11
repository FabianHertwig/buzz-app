// @vitest-environment node
import { expect, it, vi } from "vitest";
import { ARCHIVE_CHECK_MS, watchArchive } from "./archive-watch";

const pubkey = "a".repeat(64);

it("test_archived_agent_is_removed_once", async () => {
  vi.useFakeTimers();
  try {
    let archived = false;
    const archives = {
      supported: true,
      refresh: vi.fn(async () => {}),
      state: () =>
        archived ? ("archived" as const) : ("not-archived" as const),
    };
    const removed = vi.fn(async () => {});
    watchArchive(archives, pubkey, removed);
    await vi.advanceTimersByTimeAsync(0);
    expect(removed).not.toHaveBeenCalled();
    archived = true;
    await vi.advanceTimersByTimeAsync(ARCHIVE_CHECK_MS);
    await vi.advanceTimersByTimeAsync(ARCHIVE_CHECK_MS * 3);
    expect(removed).toHaveBeenCalledTimes(1);
    expect(archives.refresh).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it("test_relay_without_an_archive_is_not_watched", () => {
  const refresh = vi.fn(async () => {});
  watchArchive(
    { supported: false, refresh, state: () => "unknown" },
    pubkey,
    async () => {},
  );
  expect(refresh).not.toHaveBeenCalled();
});
