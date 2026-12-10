// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  Agent,
  Agents,
  OwnerOnboarding,
} from "../../features/agents/service";
import type { ChannelSummary } from "../../features/relay/contracts";
import type { RelaySession } from "../../features/relay/session";
import type { OnboardingCommand } from "./onboarding-command";
import { forgetPreviews } from "./setup-previews";
import { OwnerSetup } from "./OwnerSetup";

vi.mock("../agents/AgentIdentityDialog", () => ({
  AgentIdentityDialog: ({
    onClose,
    onSaved,
  }: {
    onClose(): void;
    onSaved?(): void;
  }) => (
    <div role="dialog" aria-label="Change avatar">
      <button
        type="button"
        onClick={() => {
          onSaved?.();
          onClose();
        }}
      >
        Save avatar
      </button>
      <button type="button" onClick={onClose}>
        Close avatar
      </button>
    </div>
  ),
}));

beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  localStorage.clear();
});

const active = (next: string | undefined, revision = 1): OwnerOnboarding => ({
  status: "ACTIVE",
  revision,
  ...(next ? { next } : {}),
});

const viewer = "a".repeat(64);
const scope = `https://test.example:${viewer}`;
const agentKey = "b".repeat(64);
const travel: ChannelSummary = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "travel-planning",
  description: "Trips and itineraries",
  channelType: "stream",
  readOnly: true,
};
const cooking: ChannelSummary = {
  id: "22222222-2222-4222-8222-222222222222",
  name: "cooking",
  channelType: "stream",
  readOnly: true,
};

function fakeSession() {
  let list = { status: "ready", channels: [] as ChannelSummary[] };
  const listeners = new Set<() => void>();
  const searchPublic = vi.fn(async () => ({
    channels: [cooking],
    partial: false,
  }));
  const session = {
    viewer,
    channels: {
      list: () => list,
      ensureList: () => {},
      subscribeList: (listener: () => void) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
      browseDirectory: () => [travel, cooking],
      readDirectory: vi.fn(async () => ({ partial: false })),
      subscribeDirectory: () => () => {},
      searchPublic,
      matchPublic: () => [cooking],
      get: (id: string) => (id === cooking.id ? cooking : undefined),
    },
  } as unknown as RelaySession;
  return {
    session,
    searchPublic,
    setChannels(next: ChannelSummary[]) {
      list = { status: "ready", channels: next };
      for (const listener of listeners) listener();
    },
  };
}

function fixture(
  progress: OwnerOnboarding | undefined,
  options: { agent?: boolean } = {},
) {
  forgetPreviews(scope, agentKey);
  const relay = fakeSession();
  const onPreview = vi.fn();
  const onOpenInvite = vi.fn();
  const send = vi.fn((_command: OnboardingCommand) => "e".repeat(64));
  const retry = vi.fn();
  const failure = vi.fn((_id: string): string | undefined => undefined);
  const refresh = vi.fn(async () => progress);
  const commands = { send, retry, failure };
  const element = (shown: OwnerOnboarding | undefined) => (
    <OwnerSetup
      session={relay.session}
      scope={scope}
      agentKey={agentKey}
      onPreview={onPreview}
      onOpenInvite={onOpenInvite}
      progress={shown}
      refresh={refresh}
      commands={commands}
      agent={
        options.agent === false
          ? undefined
          : ({ pubkey: "b".repeat(64) } as Agent)
      }
      agents={{} as Agents}
    />
  );
  const view = render(element(progress));
  return {
    relay,
    onPreview,
    onOpenInvite,
    send,
    retry,
    failure,
    refresh,
    rerender: (shown: OwnerOnboarding | undefined) =>
      view.rerender(element(shown)),
  };
}

const user = () => userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
const strip = () => screen.queryByRole("region", { name: "Set up Buzz" });

it("shows only the provider's next step, and nothing until it has progress or once it ends", () => {
  fixture(undefined);
  expect(strip()).not.toBeInTheDocument();
  cleanup();
  for (const shown of [
    { status: "COMPLETED" as const, revision: 4 },
    { status: "OPTED_OUT" as const, revision: 4 },
    active("NAME"),
    active("GOAL"),
    active(undefined),
  ]) {
    fixture(shown);
    expect(strip()).not.toBeInTheDocument();
    cleanup();
  }
  fixture(active("AVATAR"));
  expect(strip()).toBeVisible();
  expect(
    screen.getByRole("button", { name: "Choose an avatar" }),
  ).toBeVisible();
  expect(
    screen.getByRole("button", { name: "Skip the avatar step" }),
  ).toBeVisible();
  expect(screen.getByRole("button", { name: "Later" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Stop setup" })).toBeVisible();
});

it("posts nothing until a button is pressed, and writes no local key", async () => {
  const f = fixture(active("AVATAR"));
  expect(f.send).not.toHaveBeenCalled();
  await user().click(screen.getByRole("button", { name: "Later" }));
  expect(f.send).toHaveBeenCalledExactlyOnceWith({ action: "later" });
  expect(localStorage.length).toBe(0);
});

it("sends a per-step skip, and stays pending until the provider's revision moves", async () => {
  const f = fixture(active("AVATAR", 3));
  await user().click(
    screen.getByRole("button", { name: "Skip the avatar step" }),
  );
  expect(f.send).toHaveBeenCalledExactlyOnceWith({
    action: "skip",
    step: "AVATAR",
  });
  expect(screen.getByRole("status")).toHaveTextContent("Saving…");
  expect(screen.getByRole("button", { name: "Later" })).toBeDisabled();

  await act(() => vi.advanceTimersByTimeAsync(5_000));
  expect(f.refresh).toHaveBeenCalled();
  expect(screen.getByRole("status")).toHaveTextContent("Saving…");

  f.refresh.mockResolvedValue(active("CHANNELS", 4));
  await act(() => vi.advanceTimersByTimeAsync(1_500));
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
  f.rerender(active("CHANNELS", 4));
  expect(
    screen.getByRole("button", { name: "Skip the channels step" }),
  ).toBeVisible();
});

it("shows an error when the provider never shows the change, and Retry sends the same signed event again", async () => {
  const f = fixture(active("AVATAR", 3));
  await user().click(screen.getByRole("button", { name: "Later" }));
  await act(() => vi.advanceTimersByTimeAsync(31_000));

  const alert = screen.getByRole("alert");
  expect(alert).toHaveTextContent("hasn’t seen this take effect");
  await user().click(screen.getByRole("button", { name: "Retry" }));
  expect(f.retry).toHaveBeenCalledExactlyOnceWith("e".repeat(64));
  expect(f.send).toHaveBeenCalledOnce();
  expect(screen.getByRole("status")).toHaveTextContent("Saving…");
});

it("shows a failed delivery and retries the same event; a send that never left retries by sending", async () => {
  const f = fixture(active("AVATAR", 3));
  f.failure.mockReturnValue("The relay refused it.");
  await user().click(screen.getByRole("button", { name: "Later" }));
  await act(() => vi.advanceTimersByTimeAsync(1_500));
  expect(screen.getByRole("alert")).toHaveTextContent("The relay refused it.");
  f.failure.mockReturnValue(undefined);
  await user().click(screen.getByRole("button", { name: "Retry" }));
  expect(f.retry).toHaveBeenCalledExactlyOnceWith("e".repeat(64));
  expect(f.send).toHaveBeenCalledOnce();
  cleanup();

  const g = fixture(active("AVATAR", 3));
  g.send.mockImplementationOnce(() => {
    throw new Error("You can’t write here.");
  });
  await user().click(screen.getByRole("button", { name: "Later" }));
  expect(screen.getByRole("alert")).toHaveTextContent("You can’t write here.");
  await user().click(screen.getByRole("button", { name: "Retry" }));
  expect(g.send).toHaveBeenCalledTimes(2);
  expect(g.retry).not.toHaveBeenCalled();
});

it("sends the avatar done command only after the avatar has saved", async () => {
  const f = fixture(active("AVATAR"));
  await user().click(screen.getByRole("button", { name: "Choose an avatar" }));
  await user().click(screen.getByRole("button", { name: "Close avatar" }));
  expect(f.send).not.toHaveBeenCalled();

  await user().click(screen.getByRole("button", { name: "Choose an avatar" }));
  await user().click(screen.getByRole("button", { name: "Save avatar" }));
  expect(f.send).toHaveBeenCalledExactlyOnceWith({
    action: "done",
    step: "AVATAR",
  });
});

it("ends setup only after a confirmation that says it is for good", async () => {
  const f = fixture(active("AVATAR"));
  await user().click(screen.getByRole("button", { name: "Stop setup" }));
  const dialog = await screen.findByRole("alertdialog");
  expect(dialog).toHaveTextContent("ends setup for good");
  await user().click(screen.getByRole("button", { name: "Keep setting up" }));
  expect(f.send).not.toHaveBeenCalled();

  await user().click(screen.getByRole("button", { name: "Stop setup" }));
  await screen.findByRole("alertdialog");
  await user().click(
    screen.getAllByRole("button", { name: "Stop setup" }).at(-1) as HTMLElement,
  );
  expect(f.send).toHaveBeenCalledExactlyOnceWith({ action: "stop" });
});

it("offers no avatar button for an agent it cannot read yet, but still a skip", () => {
  fixture(active("AVATAR"), { agent: false });
  expect(
    screen.queryByRole("button", { name: "Choose an avatar" }),
  ).not.toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: "Skip the avatar step" }),
  ).toBeVisible();
});

const withGoal = (next: string, goal = "plan a trip"): OwnerOnboarding => ({
  status: "ACTIVE",
  revision: 2,
  next,
  goal,
});

it("suggests public channels that fit the saved goal, as previews with no Join of their own", async () => {
  const f = fixture(withGoal("CHANNELS"));
  const cards = await screen.findByRole("list", {
    name: "Channels that fit your goal",
  });
  expect(cards).toHaveTextContent("#travel-planning");
  expect(cards).not.toHaveTextContent("#cooking");
  expect(
    screen.queryByRole("button", { name: /join/i }),
  ).not.toBeInTheDocument();
  await user().click(
    screen.getByRole("button", { name: "Preview #travel-planning" }),
  );
  expect(f.onPreview).toHaveBeenCalledExactlyOnceWith(travel.id);
  expect(f.send).not.toHaveBeenCalled();
});

it("offers typed search beside the suggestions, and no suggestions without a goal", async () => {
  const f = fixture({ status: "ACTIVE", revision: 2, next: "CHANNELS" });
  expect(
    screen.queryByRole("list", { name: "Channels that fit your goal" }),
  ).not.toBeInTheDocument();
  expect(f.relay.searchPublic).not.toHaveBeenCalled();
  await user().click(screen.getByRole("button", { name: "Search channels" }));
  await user().type(
    screen.getByRole("searchbox", { name: "Search public channels" }),
    "coo",
  );
  await act(() => vi.advanceTimersByTimeAsync(500));
  await user().click(
    await screen.findByRole("button", { name: "Preview #cooking" }),
  );
  expect(f.onPreview).toHaveBeenCalledExactlyOnceWith(cooking.id);
});

it("reports a join only after the owner previewed the channel and the relay confirms they joined it", async () => {
  const f = fixture(withGoal("CHANNELS"));
  await user().click(
    await screen.findByRole("button", { name: "Preview #travel-planning" }),
  );
  f.relay.setChannels([{ ...travel }]);
  await act(() => vi.advanceTimersByTimeAsync(10));
  expect(f.send).not.toHaveBeenCalled();

  f.relay.setChannels([
    {
      id: cooking.id,
      name: "cooking",
      channelType: "stream",
      members: [viewer],
    },
  ]);
  await act(() => vi.advanceTimersByTimeAsync(10));
  expect(f.send).not.toHaveBeenCalled();

  const { readOnly: _readOnly, ...joined } = travel;
  f.relay.setChannels([{ ...joined, members: [viewer] }]);
  await act(() => vi.advanceTimersByTimeAsync(10));
  expect(f.send).toHaveBeenCalledExactlyOnceWith({
    action: "done",
    step: "CHANNELS",
    channel: { id: travel.id, name: travel.name },
  });
});

it("opens the invite settings only after the owner confirms, and that alone leaves the invite step open", async () => {
  const f = fixture(withGoal("INVITE"));
  await user().click(screen.getByRole("button", { name: "Invite teammates" }));
  const dialog = await screen.findByRole("alertdialog");
  expect(dialog).toHaveTextContent(
    "Open invite settings to create an invite link.",
  );
  expect(f.onOpenInvite).not.toHaveBeenCalled();

  await user().click(screen.getByRole("button", { name: "Not now" }));
  await user().click(screen.getByRole("button", { name: "Invite teammates" }));
  await screen.findByRole("alertdialog");
  await user().keyboard("{Escape}");
  expect(f.onOpenInvite).not.toHaveBeenCalled();

  await user().click(screen.getByRole("button", { name: "Invite teammates" }));
  await user().click(
    await screen.findByRole("button", { name: "Open invite settings" }),
  );
  expect(f.onOpenInvite).toHaveBeenCalledOnce();
  expect(f.send).not.toHaveBeenCalled();
  expect(
    screen.getByRole("button", { name: "Skip the invite step" }),
  ).toBeVisible();
});

it("offers I'm done inviting whenever invite is the provider's next step, even on a fresh mount, and sends done only when pressed", async () => {
  const f = fixture(withGoal("INVITE"));
  const done = screen.getByRole("button", { name: "I’m done inviting" });
  expect(done).toBeVisible();
  expect(f.send).not.toHaveBeenCalled();
  cleanup();

  const g = fixture(withGoal("INVITE"));
  await user().click(screen.getByRole("button", { name: "I’m done inviting" }));
  expect(g.send).toHaveBeenCalledExactlyOnceWith({
    action: "done",
    step: "INVITE",
  });
  cleanup();

  fixture(withGoal("CHANNELS"));
  expect(
    screen.queryByRole("button", { name: "I’m done inviting" }),
  ).not.toBeInTheDocument();
});

const joinedTravel: ChannelSummary = {
  id: travel.id,
  name: travel.name,
  channelType: "stream",
  members: [viewer],
};

it("lists the open channels the owner is already in, and confirming one sends done for it, as after a restart", async () => {
  const f = fixture(withGoal("CHANNELS", "plan something"));
  f.relay.setChannels([
    joinedTravel,
    { id: "dm-1", name: "dm", channelType: "dm", members: [viewer, agentKey] },
    {
      id: "p-1",
      name: "secret",
      channelType: "stream",
      private: true,
      members: [viewer],
    },
    {
      id: "s-1",
      name: "solo",
      channelType: "solo",
      private: true,
      members: [viewer, agentKey],
    },
    { ...cooking, members: [viewer] },
  ]);
  const cards = await screen.findByRole("list", {
    name: "Channels you are already in",
  });
  expect(cards).toHaveTextContent("#travel-planning");
  expect(cards).not.toHaveTextContent("#secret");
  expect(cards).not.toHaveTextContent("#solo");
  expect(cards).not.toHaveTextContent("#dm");
  expect(f.send).not.toHaveBeenCalled();

  await user().click(
    screen.getByRole("button", { name: "I joined #travel-planning" }),
  );
  expect(f.send).toHaveBeenCalledExactlyOnceWith({
    action: "done",
    step: "CHANNELS",
    channel: { id: travel.id, name: travel.name },
  });
  expect(f.onPreview).not.toHaveBeenCalled();
});

it("shows no already-joined list outside the channels step, and joins nothing itself", async () => {
  const f = fixture(withGoal("AVATAR"));
  f.relay.setChannels([joinedTravel]);
  await act(() => vi.advanceTimersByTimeAsync(10));
  expect(
    screen.queryByRole("list", { name: "Channels you are already in" }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: /join/i }),
  ).not.toBeInTheDocument();
});

it("suggests only channels the directory names, never anything taken from the goal", async () => {
  fixture(withGoal("CHANNELS", "kayaking in patagonia"));
  await act(() => vi.advanceTimersByTimeAsync(10));
  expect(
    screen.queryByRole("list", { name: "Channels that fit your goal" }),
  ).not.toBeInTheDocument();
  expect(screen.queryByText(/kayaking|patagonia/i)).not.toBeInTheDocument();
});
