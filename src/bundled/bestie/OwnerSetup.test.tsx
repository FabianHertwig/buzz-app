// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { Agent, Agents } from "../../features/agents/service";
import { OwnerSetup } from "./OwnerSetup";

vi.mock("../agents/AgentIdentityDialog", () => ({
  AgentIdentityDialog: ({ onClose }: { onClose(): void }) => (
    <div role="dialog" aria-label="Change avatar">
      <button type="button" onClick={onClose}>
        Close avatar
      </button>
    </div>
  ),
}));

afterEach(cleanup);

function fixture(withAgent = true) {
  const onDismiss = vi.fn();
  render(
    <OwnerSetup
      agent={withAgent ? ({ pubkey: "b".repeat(64) } as Agent) : undefined}
      agents={{} as Agents}
      onDismiss={onDismiss}
    />,
  );
  return { onDismiss };
}

it("starts nothing on its own: no dialog until the owner asks", () => {
  const f = fixture();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(f.onDismiss).not.toHaveBeenCalled();
});

it("opens the avatar picker on request, and every step can be skipped", async () => {
  const f = fixture();
  await userEvent.click(
    screen.getByRole("button", { name: "Choose an avatar" }),
  );
  await userEvent.click(
    await screen.findByRole("button", { name: "Close avatar" }),
  );
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Skip setup" }));
  expect(f.onDismiss).toHaveBeenCalledOnce();
});

it("offers no avatar step for an agent it cannot read yet", () => {
  fixture(false);
  expect(
    screen.queryByRole("button", { name: "Choose an avatar" }),
  ).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Skip setup" })).toBeVisible();
});
