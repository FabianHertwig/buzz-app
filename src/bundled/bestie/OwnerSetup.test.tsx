// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { Agent, Agents } from "../../features/agents/service";
import type { ChannelSummary } from "../../features/relay/contracts";
import type { ComposerSession } from "../../features/messages/composer-session";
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

const announcements: ChannelSummary = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "announcements",
  description: "News for everyone",
  channelType: "stream",
  readOnly: true,
};

function fixture(withAgent = true) {
  const searchPublic = vi.fn(async () => ({
    channels: [announcements],
    partial: false,
  }));
  const session = {
    channels: {
      searchPublic,
      matchPublic: () => [announcements],
      get: (id: string) =>
        id === announcements.id ? announcements : undefined,
    },
  } as unknown as ComposerSession;
  const onPreview = vi.fn();
  const onOpenInvite = vi.fn();
  const onDismiss = vi.fn();
  render(
    <OwnerSetup
      session={session}
      agent={withAgent ? ({ pubkey: "b".repeat(64) } as Agent) : undefined}
      agents={{} as Agents}
      onPreview={onPreview}
      onOpenInvite={onOpenInvite}
      onDismiss={onDismiss}
    />,
  );
  return { searchPublic, onPreview, onOpenInvite, onDismiss };
}

it("starts nothing on its own: no search, preview, invite or dialog until the owner asks", () => {
  const f = fixture();
  expect(f.searchPublic).not.toHaveBeenCalled();
  expect(f.onPreview).not.toHaveBeenCalled();
  expect(f.onOpenInvite).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
});

it("previews a public channel the owner searched for, and offers no Join of its own", async () => {
  const f = fixture();
  await userEvent.click(screen.getByRole("button", { name: "Find channels" }));
  await userEvent.type(
    screen.getByRole("searchbox", { name: "Search public channels" }),
    "ann",
  );
  const card = await screen.findByRole("listitem");
  expect(card).toHaveTextContent("#announcements");
  expect(card).toHaveTextContent("News for everyone");
  expect(
    screen.queryByRole("button", { name: /join/i }),
  ).not.toBeInTheDocument();
  await userEvent.click(
    screen.getByRole("button", { name: "Preview #announcements" }),
  );
  expect(f.onPreview).toHaveBeenCalledExactlyOnceWith(announcements.id);
});

it("opens the invite settings only after the owner confirms", async () => {
  const f = fixture();
  await userEvent.click(
    screen.getByRole("button", { name: "Invite teammates" }),
  );
  const dialog = await screen.findByRole("alertdialog");
  expect(dialog).toHaveTextContent("can create an invite link");
  expect(f.onOpenInvite).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Not now" }));
  await waitFor(() =>
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument(),
  );
  await userEvent.click(
    screen.getByRole("button", { name: "Invite teammates" }),
  );
  await screen.findByRole("alertdialog");
  await userEvent.keyboard("{Escape}");
  await waitFor(() =>
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument(),
  );
  expect(f.onOpenInvite).not.toHaveBeenCalled();
  await userEvent.click(
    screen.getByRole("button", { name: "Invite teammates" }),
  );
  await userEvent.click(
    await screen.findByRole("button", { name: "Open invite settings" }),
  );
  expect(f.onOpenInvite).toHaveBeenCalledOnce();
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
