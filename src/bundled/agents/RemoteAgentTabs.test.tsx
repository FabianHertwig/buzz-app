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

function agents(teams: { id: string; name: string; members: string[] }[]) {
  return {
    save: vi.fn(async () => {}),
    snapshot: () => ({ teams }),
    subscribe: () => () => {},
    configHistory: () => undefined,
  } as unknown as Agents;
}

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
