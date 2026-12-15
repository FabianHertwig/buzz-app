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

it("refuses a name with an invisible character before pairing", () => {
  open(native({ phase: "idle" }));
  const pair = screen.getByRole("button", { name: "Pair server" });
  fireEvent.change(screen.getByLabelText("Agent 1 name"), {
    target: { value: "Sc\u200bout" },
  });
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

it("offers pairing again with the same rows once the code expires", async () => {
  open(native({ phase: "expired" }));
  fireEvent.change(screen.getByLabelText("Agent 1 name"), {
    target: { value: "Scout" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Pair server" }));
  expect(await screen.findByText(/The pairing code expired/)).toBeTruthy();
  expect(screen.getByLabelText("Agent 1 name")).toHaveProperty(
    "value",
    "Scout",
  );
  expect(screen.getByRole("button", { name: "Pair server" })).toHaveProperty(
    "disabled",
    false,
  );
});

it("retries a failed listing over the agents the server holds", async () => {
  const addRemoteAgents = vi
    .fn(async () => {})
    .mockRejectedValueOnce(new Error("relay down"));
  open(native({ phase: "added", agents: added }), addRemoteAgents);
  fireEvent.change(screen.getByLabelText("Agent 1 name"), {
    target: { value: "Scout" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Pair server" }));
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  expect(await screen.findByText(/Added Scout\./)).toBeTruthy();
  expect(addRemoteAgents).toHaveBeenCalledTimes(2);
  expect(addRemoteAgents).toHaveBeenLastCalledWith(added);
});

it("offers one Cancel while codes are compared, and it denies them", async () => {
  const api = native({ phase: "code", code: "123456" } as PairingStatus);
  open(api);
  fireEvent.change(screen.getByLabelText("Agent 1 name"), {
    target: { value: "Scout" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Pair server" }));
  await screen.findByText("123 456");
  const cancel = screen.getAllByRole("button", { name: "Cancel" });
  expect(cancel).toHaveLength(1);
  fireEvent.click(cancel[0] as HTMLElement);
  await waitFor(() => expect(api.deny).toHaveBeenCalled());
});

it("shows why a refused batch wasn't added", async () => {
  open(
    native({ phase: "refused", message: "The server didn’t add the agents." }),
  );
  fireEvent.change(screen.getByLabelText("Agent 1 name"), {
    target: { value: "Scout" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Pair server" }));
  expect((await screen.findByRole("alert")).textContent).toContain(
    "didn’t add the agents",
  );
});
