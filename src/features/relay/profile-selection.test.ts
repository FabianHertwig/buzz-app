import { expect, it, vi } from "vitest";
import type { RelayEvent } from "./events";
import { createProfileDirectory } from "./profile-directory";
import { selectProfiles } from "./profile-selection";
import { unsignedProfiles } from "./testing";

it("notifies a selection only when one of its own profiles changes", () => {
  const directory = createProfileDirectory({ read: async () => [] });
  const [mine, ...others] = unsignedProfiles(4, "S") as [
    RelayEvent,
    ...RelayEvent[],
  ];
  const selection = selectProfiles(directory.queries, [mine.pubkey]);
  const listener = vi.fn();
  const stop = selection.subscribe(listener);
  directory.accept(others);
  expect(listener).not.toHaveBeenCalled();
  directory.accept([mine]);
  expect(listener).toHaveBeenCalledTimes(1);
  expect(selection.snapshot().get(mine.pubkey)?.name).toBe("S0");
  stop();
  directory.dispose();
});
