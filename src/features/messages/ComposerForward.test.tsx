// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { ChannelMessage, Profile } from "../relay/contracts";
import type { ComposerSession } from "./composer-session";
import { useComposerForward } from "./ComposerForward";

afterEach(cleanup);

const origin = "https://community.example.org";
const author = "a".repeat(64);

function setup() {
  let profiles: ReadonlyMap<string, Profile> = new Map();
  const listeners = new Set<() => void>();
  const row = {
    id: "source-message",
    channelId: "source",
    authorId: author,
    createdAt: 1,
    content: "Shipping notes",
    attachments: [],
    mentions: [],
  } as unknown as ChannelMessage;
  const session = {
    scope: `${origin}:${"f".repeat(64)}`,
    profiles: {
      snapshot: () => profiles,
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    channels: {
      list: () => ({ status: "ready", channels: [] }),
      subscribeList: () => () => {},
    },
    // A detached composer resolves forwards through its owning session.
    forwarding: { resolve: async () => ({ row, privateSource: false }) },
  } as unknown as ComposerSession;
  const load = (name: string) => {
    profiles = new Map([[author, { name } as Profile]]);
    for (const listener of listeners) listener();
  };
  return { session, listeners, load };
}

it("does not redraw an idle consumer when unrelated profiles load", () => {
  const { session, load } = setup();
  let renders = 0;
  renderHook(() => {
    renders++;
    return useComposerForward(session, null, "destination", "");
  });
  const settled = renders;
  act(() => load("Avery Chen"));
  expect(renders).toBe(settled);
});

it("names an attached forward's author once their profile loads", async () => {
  const { session, load } = setup();
  const reference = {
    version: 1,
    origin,
    channelId: "source",
    id: "source-message",
  } as const;
  const { result } = renderHook(() =>
    useComposerForward(session, reference, "destination", ""),
  );
  await waitFor(() => expect(result.current.name).toBe(author.slice(0, 10)));
  act(() => load("Avery Chen"));
  expect(result.current.name).toBe("Avery Chen");
});
