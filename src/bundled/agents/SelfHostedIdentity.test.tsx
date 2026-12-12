// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createPortal } from "react-dom";
import { afterEach, expect, it, vi } from "vitest";
import type { Agent, Agents } from "../../features/agents/types";
import { SelfHostedIdentity } from "./AgentsPage";

// The real dialog's form sits in a portal, as this one does.
vi.mock("./AgentIdentityDialog", () => ({
  AgentIdentityDialog: ({ agent, agents }: { agent: Agent; agents: Agents }) =>
    createPortal(
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void agents.save(agent.key, { picture: "https://x.test/a.png" });
        }}
      >
        <button type="submit">Save changes</button>
      </form>,
      document.body,
    ),
}));

afterEach(cleanup);

const agent = {
  key: "b".repeat(64),
  pubkey: "b".repeat(64),
  name: "Scout",
  selfHosted: true,
} as unknown as Agent;

const service = () => ({ save: vi.fn(async () => {}) }) as unknown as Agents;

it("renames through its listing", async () => {
  const agents = service();
  render(<SelfHostedIdentity agents={agents} agent={agent} />);
  fireEvent.change(screen.getByLabelText("Name"), {
    target: { value: "Ranger" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Rename" }));
  await vi.waitFor(() =>
    expect(agents.save).toHaveBeenCalledWith(agent.key, { name: "Ranger" }),
  );
});

it("saves an avatar alone, without renaming", async () => {
  const agents = service();
  render(<SelfHostedIdentity agents={agents} agent={agent} />);
  fireEvent.change(screen.getByLabelText("Name"), {
    target: { value: "Draft" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Change avatar" }));
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await vi.waitFor(() => expect(agents.save).toHaveBeenCalledOnce());
  expect(agents.save).toHaveBeenCalledWith(agent.key, {
    picture: "https://x.test/a.png",
  });
});

it("follows a name changed elsewhere until edited here", () => {
  const agents = service();
  const { rerender } = render(
    <SelfHostedIdentity agents={agents} agent={agent} />,
  );
  rerender(
    <SelfHostedIdentity agents={agents} agent={{ ...agent, name: "Far" }} />,
  );
  expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Far");
});
