// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { Agent, Agents } from "../../features/agents/types";
import { RemoteAgentTabs } from "./RemoteAgentTabs";

afterEach(cleanup);

const agent = {
  key: "b".repeat(64),
  pubkey: "b".repeat(64),
  name: "Scout",
  type: "buzz.goose/goose",
  place: "elsewhere",
  selfHosted: true,
  config: { instructions: "old" },
  configBase: { instructions: "head1" },
} as unknown as Agent;

function agents(
  teams: { id: string; name: string; members: string[] }[],
  addedTabs: Agents["addedTabs"] = () => [],
) {
  const snapshot = { teams };
  return {
    save: vi.fn(async () => {}),
    snapshot: () => snapshot,
    subscribe: () => () => {},
    configHistory: () => undefined,
    addedTabs,
  } as unknown as Agents;
}

it("adds the plugin tabs that take a self-hosted agent", () => {
  const tab = (key: string, when?: (agent: Agent) => boolean) => ({
    key,
    title: key,
    component: ({ agent }: { agent: Agent }) => (
      <p>{`${key} for ${agent.name}`}</p>
    ),
    ...(when && { when }),
  });
  const service = agents(
    [],
    () =>
      [
        tab("Attention", (agent) => !!agent.selfHosted),
        // One that says nothing shows for agents here only.
        tab("Memory"),
        tab("Local", (agent) => agent.place === "here"),
      ] as never,
  );
  render(<RemoteAgentTabs agents={service} agent={agent} type={undefined} />);
  expect(screen.queryByRole("tab", { name: "Memory" })).toBeNull();
  expect(screen.queryByRole("tab", { name: "Local" })).toBeNull();
  fireEvent.click(screen.getByRole("tab", { name: "Attention" }));
  expect(screen.getByText("Attention for Scout")).toBeTruthy();
});

it("saves instructions as a revision of the head it opened", async () => {
  const service = agents([]);
  render(<RemoteAgentTabs agents={service} agent={agent} type={undefined} />);
  fireEvent.change(screen.getByLabelText("Instructions"), {
    target: { value: "new" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await vi.waitFor(() =>
    expect(service.save).toHaveBeenCalledWith(agent.key, {
      config: { instructions: "new" },
      base: { instructions: "head1" },
    }),
  );
});

it("lists the teams the agent is on", () => {
  render(
    <RemoteAgentTabs
      agents={agents([
        { id: "t", name: "Crew", members: [agent.pubkey] },
        { id: "u", name: "Other", members: [] },
      ])}
      agent={agent}
      type={undefined}
    />,
  );
  fireEvent.click(screen.getByRole("tab", { name: "Teams" }));
  expect(screen.getByText("Crew")).toBeTruthy();
  expect(screen.queryByText("Other")).toBeNull();
});

it("saves twice in a row, each on the head the last save left", async () => {
  let base = { instructions: "head1" };
  const service = {
    ...agents([]),
    save: vi.fn(async () => {
      base = { instructions: `head${Number(base.instructions.slice(4)) + 1}` };
    }),
  } as unknown as Agents;
  const { rerender } = render(
    <RemoteAgentTabs agents={service} agent={agent} type={undefined} />,
  );
  const edit = async (value: string) => {
    fireEvent.change(screen.getByLabelText("Instructions"), {
      target: { value },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await vi.waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Save" }) as HTMLButtonElement)
          .disabled,
      ).toBe(true),
    );
    rerender(
      <RemoteAgentTabs
        agents={service}
        agent={{ ...agent, config: { instructions: value }, configBase: base }}
        type={undefined}
      />,
    );
  };
  await edit("one");
  await edit("two");
  expect(service.save).toHaveBeenLastCalledWith(agent.key, {
    config: { instructions: "two" },
    base: { instructions: "head2" },
  });
});

it("shows config that arrives while the form is clean", () => {
  const { rerender } = render(
    <RemoteAgentTabs
      agents={agents([])}
      agent={{ ...agent, config: {}, configProblem: "Waiting" } as Agent}
      type={undefined}
    />,
  );
  expect(
    (screen.getByLabelText("Instructions") as HTMLTextAreaElement).disabled,
  ).toBe(true);
  rerender(
    <RemoteAgentTabs agents={agents([])} agent={agent} type={undefined} />,
  );
  expect(
    (screen.getByLabelText("Instructions") as HTMLTextAreaElement).value,
  ).toBe("old");
});

it("waits, locked, until its config arrives", () => {
  const { configBase: _, ...waiting } = agent;
  render(
    <RemoteAgentTabs
      agents={agents([])}
      agent={waiting as Agent}
      type={undefined}
    />,
  );
  expect(
    (screen.getByLabelText("Instructions") as HTMLTextAreaElement).disabled,
  ).toBe(true);
  expect(screen.getByText(/Waiting for its config/)).toBeTruthy();
});
