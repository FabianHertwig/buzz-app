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
import type { OnboardingCommand } from "./onboarding-command";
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

function fixture(
  progress: OwnerOnboarding | undefined,
  options: { agent?: boolean } = {},
) {
  const send = vi.fn((_command: OnboardingCommand) => "e".repeat(64));
  const retry = vi.fn();
  const failure = vi.fn((_id: string): string | undefined => undefined);
  const refresh = vi.fn(async () => progress);
  const commands = { send, retry, failure };
  const element = (shown: OwnerOnboarding | undefined) => (
    <OwnerSetup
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
