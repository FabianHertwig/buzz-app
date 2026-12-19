import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useSyncExternalStore } from "react";
import { onTestFinished } from "vitest";
import type {
  AgentTab,
  RegisteredAgentType,
} from "../../features/agents/service";
import { echo, setup } from "../../features/agents/service-setup";
import { AgentDetails } from "./AgentDetails";

/** Mount the harness form alongside the host switches, with live service updates. */
export async function openAgentSettings<Config>(
  component?: AgentTab<Config>["component"],
  options?: Parameters<typeof setup>[0],
) {
  const { service, ctx } = await setup({ identities: [echo], ...options });
  const types = service.types();
  const base = types.find((type) => type.key === echo.type);
  const type = component
    ? ({
        ...base,
        tabs: [
          {
            id: "settings",
            title: "Settings",
            role: "settings",
            splitSettings: true,
            component,
          },
        ],
      } as RegisteredAgentType)
    : base;
  function Details() {
    const { agents } = useSyncExternalStore(
      service.subscribe,
      service.snapshot,
    );
    const agent = agents[0];
    if (!agent) throw new Error("Missing agent");
    return (
      <AgentDetails
        agents={service}
        agent={agent}
        type={type}
        types={types}
        channels={[]}
        memories={undefined}
        onRemoved={() => {}}
        messageAction={() => null}
      />
    );
  }
  const user = userEvent.setup();
  const view = render(<Details />);
  onTestFinished(async () => {
    view.unmount();
    await ctx.fiber.dispose();
  });
  await user.click(screen.getByRole("tab", { name: "Settings" }));
  return {
    user,
    service,
    toggle: screen.getByRole("switch", { name: "Minimize my mentions" }),
  };
}
