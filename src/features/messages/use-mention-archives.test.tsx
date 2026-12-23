// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { LiveCallbacks } from "../relay/live";
import { createRelaySession } from "../relay/session";
import { keypair, scriptedTransport, signed } from "../relay/testing";
import { useArchivedKeys } from "./use-mention-archives";

const viewer = keypair(),
  relay = keypair(),
  target = keypair();
const owners: { dispose(): void }[] = [];
afterEach(() => {
  for (const owner of owners.splice(0)) owner.dispose();
});
function snapshot(time: number, keys: string[]) {
  return signed(relay, {
    kind: 13535,
    created_at: time,
    content: "",
    tags: [["-"], ...keys.map((key) => ["p", key])],
  });
}

it("reads archived keys without rendering for each read's status, and rereads after a reconnect", async () => {
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
  let live!: LiveCallbacks;
  const owner = createRelaySession({
    ...wire.transport,
    archiveAuthority: relay.pubkey,
    subscribe(callbacks) {
      live = callbacks;
      return { update() {}, retry() {}, dispose() {} };
    },
  });
  owners.push(owner);
  const archives = owner.session.archives;
  act(() => live.state({ status: "connected", routes: [] }));
  let renders = 0;
  const { result } = renderHook(() => {
    renders++;
    return useArchivedKeys({ archives }, true);
  });
  const first = await wire.sent();
  act(() => first.respond([snapshot(1, [target.pubkey])]));
  await waitFor(() => expect(result.current).toEqual([target.pubkey]));

  // A reread of the same list publishes loading, then ready: no render.
  const settled = renders;
  let reread!: Promise<void>;
  act(() => {
    reread = archives.refresh();
  });
  const second = await wire.sent();
  await act(async () => {
    second.respond([snapshot(1, [target.pubkey])]);
    await reread;
  });
  expect(archives.snapshot().status).toBe("ready");
  expect(renders).toBe(settled);

  // A reconnect retires settled evidence; the hook reads the relay again.
  act(() => {
    live.state({ status: "retrying", routes: [] });
    live.state({ status: "connected", routes: [] });
  });
  const third = await wire.sent();
  act(() => third.respond([snapshot(2, [])]));
  await waitFor(() => expect(result.current).toEqual([]));
});
