// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  render,
  renderHook,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { RelaySession } from "../relay/session";
import { readView, writeView } from "../../shared/view-state";
import { agentAvatars } from "./avatar-packs";
import { rememberFirstAgent } from "./first-creation";
import { useFirstAgentIntroduction } from "./FirstAgentWelcome";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

it("claims a legacy receipt only in the viewer’s verified DM and uses the managed portrait before a profile arrives", () => {
  const viewer = "1".repeat(64);
  const agent = "2".repeat(64);
  const other = "3".repeat(64);
  const scope = `https://community.example:${viewer}`;
  const key = `bestie-first-agent.v1:${agent}`;
  const avatar = agentAvatars[0];
  if (!avatar) throw new Error("Expected a bundled agent avatar");
  const dm = { channelType: "dm", members: [viewer, agent] };
  const channels = [
    { ...dm, id: "channel", channelType: "stream" },
    { ...dm, id: "group", members: [viewer, agent, other] },
    {
      ...dm,
      id: "departed",
      viewerMembership: { pubkey: viewer, joined: false },
    },
    { ...dm, id: "cached", cached: true },
    { ...dm, id: "archived", archived: true },
    { ...dm, id: "original" },
    { ...dm, id: "replacement" },
  ];
  const subscribe = () => () => {};
  const nova = { pubkey: agent, managedName: "Nova", avatar: avatar.url };
  const session = {
    scope,
    viewer,
    channels: { list: () => ({ channels }), subscribeList: subscribe },
    profiles: { snapshot: () => new Map(), subscribe },
    agentChoices: {
      snapshot: () => ({ identities: [nova] }),
      subscribe,
    },
  } as unknown as RelaySession;
  function Introduction({ partition, id }: { partition: string; id: string }) {
    return useFirstAgentIntroduction(session, partition, id) ?? null;
  }
  writeView(scope, key, { channel: null });
  const view = render(<Introduction partition={scope} id="channel" />);
  for (const foreign of [
    `https://community.example:${other}`,
    `https://other.example:${viewer}`,
    "malformed",
  ]) {
    writeView(foreign, key, { channel: null });
    view.rerender(<Introduction partition={foreign} id="original" />);
    expect(screen.queryByRole("article")).toBeNull();
    expect(readView(foreign, key, null)).toEqual({ channel: null });
  }
  for (const id of ["channel", "group", "departed", "cached", "archived"]) {
    view.rerender(<Introduction partition={scope} id={id} />);
    expect(screen.queryByRole("article")).toBeNull();
    expect(readView(scope, key, null)).toEqual({ channel: null });
  }
  view.rerender(<Introduction partition={scope} id="original" />);
  const welcome = screen.getByRole("article", { name: "Welcome to Buzz" });
  expect(within(welcome).getByText("Nova")).toBeVisible();
  expect(
    within(welcome)
      .getByRole("img", { name: "Nova avatar" })
      .querySelector("img"),
  ).toHaveAttribute("src", avatar.preview);
  expect(readView(scope, key, null)).toEqual({ channel: "original" });
  view.rerender(<Introduction partition={scope} id="replacement" />);
  expect(screen.queryByRole("article")).toBeNull();
  expect(readView(scope, key, null)).toEqual({ channel: "original" });
});

it("subscribes to the channel list only while a DM introduction is eligible", () => {
  const viewer = "1".repeat(64);
  const scope = `https://community.example:${viewer}`;
  const stop = vi.fn();
  const listen = vi.fn(() => stop);
  const profiles = vi.fn(() => () => {});
  const choices = vi.fn(() => () => {});
  const session = {
    scope,
    viewer,
    channels: { list: () => ({ channels: [] }), subscribeList: listen },
    profiles: { subscribe: profiles },
    agentChoices: { subscribe: choices },
  } as unknown as RelaySession;
  const view = renderHook(
    ({ id }: { id?: string }) => useFirstAgentIntroduction(session, scope, id),
    { initialProps: {} },
  );
  expect(listen).not.toHaveBeenCalled();
  view.rerender({ id: "dm" });
  expect(listen).toHaveBeenCalledOnce();
  view.rerender({});
  expect(stop).toHaveBeenCalledOnce();
  expect(profiles).not.toHaveBeenCalled();
  expect(choices).not.toHaveBeenCalled();
});

it("keeps a successful creation in its original account and community, including on retry", () => {
  const agent = {
    pubkey: "2".repeat(64),
    owner: "1".repeat(64),
    relay: "wss://community.example",
  };
  const key = `bestie-first-agent.v1:${agent.pubkey}`;
  for (const foreign of [
    `https://other.example:${agent.owner}`,
    `https://community.example:${"3".repeat(64)}`,
  ]) {
    rememberFirstAgent(foreign, agent);
    expect(readView(foreign, key, null)).toBeNull();
  }
  const scope = `https://community.example:${agent.owner}`;
  rememberFirstAgent(scope, agent);
  expect(readView(scope, key, null)).toEqual({ channel: null });
  writeView(scope, key, { channel: "original" });
  rememberFirstAgent(scope, agent);
  expect(readView(scope, key, null)).toEqual({ channel: "original" });
});
