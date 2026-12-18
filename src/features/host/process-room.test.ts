import { describe, expect, it, vi } from "vitest";
import { withRoom } from "./process-room";
import { PROCESS_LIMIT, type HostProcess } from "./service";

describe("withRoom", () => {
  const process = {} as HostProcess;
  const room = { signal: new AbortController().signal };

  it("makes room while someone waits", async () => {
    const start = vi.fn(async () => process);
    await withRoom(start, () => room)("goose", { cwd: "/" });
    expect(start).toHaveBeenCalledWith("goose", { cwd: "/", makeRoom: room });
  });

  it("starts plainly while nobody waits", async () => {
    const start = vi.fn(async () => process);
    await withRoom(start, () => undefined)("goose");
    expect(start).toHaveBeenCalledWith("goose", undefined);
  });

  it("retries a refused start with room once someone waits", async () => {
    let wanted: typeof room | undefined;
    const start = vi
      .fn()
      .mockImplementationOnce(async () => {
        wanted = room;
        throw PROCESS_LIMIT;
      })
      .mockResolvedValueOnce(process);
    await expect(withRoom(start, () => wanted)("goose")).resolves.toBe(process);
    expect(start).toHaveBeenLastCalledWith("goose", { makeRoom: room });
  });

  it.each([
    ["nobody waits", undefined, PROCESS_LIMIT],
    ["the wait has ended", { signal: AbortSignal.abort() }, PROCESS_LIMIT],
    ["the start failed otherwise", room, new Error("spawn failed")],
  ])("rethrows when %s", async (_, joined, error) => {
    let wanted: typeof joined;
    const start = vi.fn(async () => {
      wanted = joined;
      throw error;
    });
    await expect(withRoom(start, () => wanted)("goose")).rejects.toBe(error);
    expect(start).toHaveBeenCalledTimes(1);
  });
});
