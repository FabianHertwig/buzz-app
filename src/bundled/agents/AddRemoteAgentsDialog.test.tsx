// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type {
  PairingNative,
  PairingStatus,
} from "../../features/pairing/client";
import { AddRemoteAgentsDialog } from "./AddRemoteAgentsDialog";

afterEach(cleanup);

const viewer = "a".repeat(64);
const added = [
  { pubkey: "b".repeat(64), name: "Scout", tool: "buzz.goose/goose" },
];

function native(status: PairingStatus): PairingNative {
  return {
    account: vi.fn(async () => viewer),
    start: vi.fn(async () => {}),
    startAgents: vi.fn(async () => {}),
    status: vi.fn(async () => status),
    confirm: vi.fn(async () => {}),
    deny: vi.fn(async () => {}),
    cancel: vi.fn(async (): Promise<PairingStatus> => ({ phase: "cancelled" })),
  };
}

function open(api: PairingNative, addRemoteAgents = vi.fn(async () => {})) {
  render(
    <AddRemoteAgentsDialog
      agents={{ addRemoteAgents }}
      viewer={viewer}
      community="https://relay.test"
      onClose={() => {}}
      native={api}
    />,
  );
  return addRemoteAgents;
}

it("needs a name on every row before pairing", () => {
  open(native({ phase: "idle" }));
  const pair = screen.getByRole("button", { name: "Pair server" });
  expect(pair).toHaveProperty("disabled", true);
  fireEvent.change(screen.getByLabelText("Agent 1 name"), {
    target: { value: "Scout" },
  });
  expect(pair).toHaveProperty("disabled", false);
  fireEvent.click(screen.getByRole("button", { name: "Add another agent" }));
  expect(pair).toHaveProperty("disabled", true);
});

it("shows the server command for the pairing code", async () => {
  open(native({ phase: "qr", svg: "", uri: "nostrpair://x" }));
  fireEvent.change(screen.getByLabelText("Agent 1 name"), {
    target: { value: "Scout" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Pair server" }));
  expect(
    await screen.findByText("buzz-agent-host pair 'nostrpair://x'"),
  ).toBeTruthy();
});

it("lists the agents only once the server confirms them", async () => {
  const api = native({ phase: "added", agents: added });
  const addRemoteAgents = open(api);
  fireEvent.change(screen.getByLabelText("Agent 1 name"), {
    target: { value: " Scout " },
  });
  fireEvent.click(screen.getByRole("button", { name: "Pair server" }));
  await waitFor(() => expect(addRemoteAgents).toHaveBeenCalledWith(added));
  expect(api.startAgents).toHaveBeenCalledWith(
    expect.any(String),
    viewer,
    "https://relay.test",
    [{ name: "Scout", tool: "buzz.goose/goose" }],
  );
  expect(await screen.findByText(/Added Scout\./)).toBeTruthy();
});
