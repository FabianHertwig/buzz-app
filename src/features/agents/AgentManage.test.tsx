// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import { AgentArchiveRetry, AgentDelete, AgentRemoveHere } from "./AgentManage";
import type { Agent, Agents } from "./service";

afterEach(cleanup);

const agent = {
  key: "1".repeat(64),
  pubkey: "1".repeat(64),
  name: "Ada",
  type: "test/echo",
  owner: "f".repeat(64),
  relay: "wss://relay.example",
  place: "here",
  config: {},
  attention: {},
  skipped: {},
  timers: {},
  attentionEnabled: true,
} satisfies Agent;

it("deletes after confirming, and keeps the dialog open with the error when Delete fails", async () => {
  const user = userEvent.setup();
  const remove = vi
    .fn<Agents["remove"]>()
    .mockRejectedValueOnce(new Error("Credential store refused"))
    .mockResolvedValueOnce(undefined);
  const onRemoved = vi.fn();
  render(
    <AgentDelete
      agents={
        {
          remove,
          memberships: () => [],
          promotions: async () => ({ count: 0, complete: true }),
        } as unknown as Agents
      }
      agent={agent}
      onRemoved={onRemoved}
    />,
  );
  await user.click(screen.getByRole("button", { name: "Delete agent" }));
  await user.click(screen.getByRole("button", { name: "Delete" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Credential store refused",
  );
  expect(onRemoved).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Delete" }));
  await vi.waitFor(() => expect(onRemoved).toHaveBeenCalledOnce());
  expect(remove).toHaveBeenCalledWith(agent.key);
});

it("tells the owner when Delete left channels it could no longer open", async () => {
  const user = userEvent.setup();
  const remove = vi
    .fn<Agents["remove"]>()
    .mockResolvedValue({ unchecked: ["a", "b"] });
  const onRemoved = vi.fn();
  render(
    <ToastProvider>
      <AgentDelete
        agents={
          {
            remove,
            memberships: () => [],
            promotions: async () => ({ count: 0, complete: true }),
          } as unknown as Agents
        }
        agent={agent}
        onRemoved={onRemoved}
      />
    </ToastProvider>,
  );
  await user.click(screen.getByRole("button", { name: "Delete agent" }));
  await user.click(screen.getByRole("button", { name: "Delete" }));
  await vi.waitFor(() => expect(onRemoved).toHaveBeenCalledOnce());
  expect(
    await screen.findByRole("dialog", {
      name: "Ada was removed from all channels except 2 you can no longer open.",
    }),
  ).toBeInTheDocument();
});

it("offers Remove from Buzz anyway with the provider's error once its provider can't remove it", async () => {
  const user = userEvent.setup();
  const stranded =
    "Ada was hidden in this community, but couldn't be shut down: Agent not found.";
  const removeFromBuzz = vi.fn<Agents["removeFromBuzz"]>(async () => {});
  const onRemoved = vi.fn();
  render(
    <AgentDelete
      agents={
        {
          removeFromBuzz,
          memberships: () => [],
          promotions: async () => ({ count: 0, complete: true }),
        } as unknown as Agents
      }
      agent={{ ...agent, place: "hosted", strandedError: stranded }}
      onRemoved={onRemoved}
    />,
  );
  await user.click(screen.getByRole("button", { name: "Delete agent" }));
  expect(screen.getByRole("alert")).toHaveTextContent(stranded);
  expect(screen.getByText(/without deleting it remotely/)).toBeVisible();
  await user.click(
    screen.getByRole("button", { name: "Remove from Buzz anyway" }),
  );
  await vi.waitFor(() => expect(onRemoved).toHaveBeenCalledOnce());
  expect(removeFromBuzz).toHaveBeenCalledWith(agent.key);
});

it("waits for the owner-promotion count before Delete can be confirmed", async () => {
  const user = userEvent.setup();
  let answer = (_: { count: number; complete: boolean }) => {};
  const promotions = vi.fn<Agents["promotions"]>(
    () => new Promise((resolve) => (answer = resolve)),
  );
  const remove = vi.fn<Agents["remove"]>();
  render(
    <AgentDelete
      agents={
        { remove, memberships: () => [], promotions } as unknown as Agents
      }
      agent={agent}
      onRemoved={vi.fn()}
    />,
  );
  await user.click(screen.getByRole("button", { name: "Delete agent" }));
  // Loading: pressing it does nothing yet.
  await user.click(screen.getByRole("button", { name: "Delete" }));
  expect(remove).not.toHaveBeenCalled();
  answer({ count: 3, complete: true });
  expect(
    await screen.findByText(/You'll become the owner of 3 channels it owns\./),
  ).toBeVisible();
  expect(screen.getByRole("button", { name: "Delete" })).toBeEnabled();
  expect(screen.queryByText(/couldn't check every channel/)).toBeNull();
  expect(promotions).toHaveBeenCalledWith(agent.pubkey);
});

it("says when it couldn't check every channel, and still lets Delete go ahead", async () => {
  const user = userEvent.setup();
  const promotions = vi
    .fn<Agents["promotions"]>()
    .mockResolvedValueOnce({ count: 1, complete: false })
    .mockRejectedValueOnce(new Error("offline"));
  render(
    <AgentDelete
      agents={{ memberships: () => [], promotions } as unknown as Agents}
      agent={agent}
      onRemoved={vi.fn()}
    />,
  );
  await user.click(screen.getByRole("button", { name: "Delete agent" }));
  expect(
    await screen.findByText(/You'll become the owner of 1 channel it owns\./),
  ).toBeVisible();
  expect(screen.getByText(/couldn't check every channel/)).toBeVisible();
  expect(screen.getByRole("button", { name: "Delete" })).toBeEnabled();
  // Checked again on the next open.
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  await user.click(screen.getByRole("button", { name: "Delete agent" }));
  expect(await screen.findByText(/couldn't check every channel/)).toBeVisible();
  expect(screen.queryByText(/You'll become the owner/)).toBeNull();
  expect(promotions).toHaveBeenCalledTimes(2);
});

it("offers Remove from this device anyway after any failed Delete, and closes only once it is gone", async () => {
  const user = userEvent.setup();
  const remove = vi
    .fn<Agents["remove"]>()
    .mockRejectedValue(new Error("#ops: Actor not authorized"));
  const removeFromDevice = vi
    .fn<Agents["removeFromDevice"]>()
    .mockRejectedValueOnce(new Error("Credential store refused"))
    .mockResolvedValueOnce(undefined);
  const onRemoved = vi.fn();
  render(
    <AgentDelete
      agents={
        {
          remove,
          removeFromDevice,
          // A refusal before Delete marked anything.
          memberships: () => [],
          promotions: async () => ({ count: 0, complete: true }),
        } as unknown as Agents
      }
      agent={agent}
      onRemoved={onRemoved}
    />,
  );
  await user.click(screen.getByRole("button", { name: "Delete agent" }));
  expect(
    screen.queryByRole("button", { name: "Remove from this device anyway" }),
  ).toBeNull();
  await user.click(await screen.findByRole("button", { name: "Delete" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Actor not authorized",
  );
  expect(screen.getByText(/deletes its key here for good/)).toBeVisible();
  const anyway = screen.getByRole("button", {
    name: "Remove from this device anyway",
  });
  await user.click(anyway);
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Credential store refused",
  );
  expect(onRemoved).not.toHaveBeenCalled();
  await user.click(
    screen.getByRole("button", { name: "Remove from this device anyway" }),
  );
  await vi.waitFor(() => expect(onRemoved).toHaveBeenCalledOnce());
  expect(removeFromDevice).toHaveBeenCalledWith(agent.pubkey);
});

it("forgets a failed Delete's error when its dialog closes", async () => {
  const user = userEvent.setup();
  const remove = vi
    .fn<Agents["remove"]>()
    .mockRejectedValueOnce(new Error("Credential store refused"));
  render(
    <AgentDelete
      agents={
        {
          remove,
          memberships: () => [],
          promotions: async () => ({ count: 0, complete: true }),
        } as unknown as Agents
      }
      agent={agent}
      onRemoved={vi.fn()}
    />,
  );
  await user.click(screen.getByRole("button", { name: "Delete agent" }));
  await user.click(screen.getByRole("button", { name: "Delete" }));
  expect(await screen.findByRole("alert")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  await user.click(screen.getByRole("button", { name: "Delete agent" }));
  expect(screen.queryByRole("alert")).toBeNull();
});

it("retries an unchecked archive state and shows what is left", async () => {
  const user = userEvent.setup();
  const unarchive = vi
    .fn<Agents["unarchive"]>()
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce("Ada is still archived.");
  const { rerender } = render(
    <AgentArchiveRetry agents={{ unarchive }} agent={agent} />,
  );
  expect(screen.queryByText("Archive state")).toBeNull();
  rerender(
    <AgentArchiveRetry
      agents={{ unarchive }}
      agent={{ ...agent, archiveUnchecked: true }}
    />,
  );
  await user.click(screen.getByRole("button", { name: "Retry" }));
  expect(
    await screen.findByText("Couldn't check whether it's archived: offline"),
  ).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("Ada is still archived.")).toBeVisible();
  expect(unarchive).toHaveBeenCalledWith(agent.key);
});

it.each(["delete", "remove"] as const)(
  "%s starts on Cancel and Enter leaves the agent unchanged",
  async (action) => {
    const user = userEvent.setup();
    const remove = vi.fn();
    const leave = vi.fn();
    const onRemoved = vi.fn();
    const agents = {
      remove,
      leave,
      memberships: () => [],
      promotions: async () => ({ count: 0, complete: true }),
    } as unknown as Agents;
    const props = { agents, agent, onRemoved };
    render(
      action === "delete" ? (
        <AgentDelete {...props} />
      ) : (
        <AgentRemoveHere
          {...props}
          trigger={(open) => (
            <button type="button" onClick={open}>
              Remove agent
            </button>
          )}
        />
      ),
    );
    const trigger = screen.getByRole("button", {
      name: action === "delete" ? "Delete agent" : "Remove agent",
    });
    await user.click(trigger);
    const dialog = await screen.findByRole("dialog");
    await waitFor(() =>
      expect(
        within(dialog).getByRole("button", { name: "Cancel" }),
      ).toHaveFocus(),
    );
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(trigger).toHaveFocus();
    expect(remove).not.toHaveBeenCalled();
    expect(leave).not.toHaveBeenCalled();
    expect(onRemoved).not.toHaveBeenCalled();
  },
);
