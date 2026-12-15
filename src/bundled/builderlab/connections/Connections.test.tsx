// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { HostRequest, HostResponse } from "../../../features/host/service";
import { ToastProvider } from "../../../shared/design-system/ui/Toast";
import { createTestSession } from "../test-helpers";
import { createConnectionsClient } from "./client";
import { Connections } from "./Connections";
import { createConnectionsStore } from "./store";

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;
const listed = (extensions: unknown[]): HostResponse => ({
  status: 200,
  headers: {},
  body: JSON.stringify({ extensions }),
});

const SAMPLE = listed([
  { name: "slack", created: "1" },
  {
    name: "google-calendar",
    created: "1",
    expires_at_epoch_s: String((NOW + 3 * DAY) / 1000 + 1),
  },
  { name: "jira", created: "1", previously_connected: true },
]);

async function fixture(first: HostResponse = SAMPLE) {
  vi.stubEnv("VITE_BUZZ_BUILDERLAB_URL", "https://builderlab.example");
  const request = vi
    .fn(async (_input: HostRequest): Promise<HostResponse> => SAMPLE)
    .mockResolvedValueOnce(first);
  const session = createTestSession(
    async () => ({
      revision: "secret",
      account: {
        subject: "user",
        email: "a@example.com",
        canUseRemoteAgents: false,
        canUseBuilderlabDecisions: false,
        canUseHostedTranscription: false,
      },
    }),
    undefined,
    { request: (input) => request(input) },
  );
  await session.signIn();
  const store = createConnectionsStore(
    createConnectionsClient(session),
    session,
  );
  const openPage = vi.fn(async (_name?: string) => {});
  const onOverview = vi.fn();
  render(
    <ToastProvider>
      <Connections
        store={store}
        session={session}
        active={() => true}
        openPage={openPage}
        onOverview={onOverview}
        now={() => NOW}
      />
    </ToastProvider>,
  );
  await waitFor(() => expect(request).toHaveBeenCalled());
  return { request, session, store, openPage, onOverview };
}

it("lists expired connections first and reconnects only those in the browser", async () => {
  const { openPage, store } = await fixture();
  const awaitReconnect = vi.spyOn(store, "awaitReconnect");
  const list = await screen.findByRole("list", { name: "Your connections" });
  const [jira, calendar, slack] = within(list).getAllByRole(
    "listitem",
  ) as HTMLElement[];
  expect(within(jira as HTMLElement).getByText("Expired")).toBeInTheDocument();
  expect(
    within(calendar as HTMLElement).getByText("Connected · expires in 3 days"),
  ).toBeInTheDocument();
  expect(
    within(calendar as HTMLElement).queryByRole("button", {
      name: /Reconnect/,
    }),
  ).not.toBeInTheDocument();
  expect(
    within(slack as HTMLElement).getByText("Connected"),
  ).toBeInTheDocument();
  expect(screen.getByRole("status")).toHaveTextContent(
    "1 connection needs attention",
  );
  await userEvent.click(screen.getByRole("button", { name: "Reconnect Jira" }));
  expect(openPage).toHaveBeenCalledWith("jira");
  expect(awaitReconnect).toHaveBeenCalledWith("jira");
  await userEvent.click(screen.getByRole("button", { name: /Add connection/ }));
  expect(openPage).toHaveBeenLastCalledWith(undefined);
});

it("summarizes the list for its Settings card", async () => {
  const { onOverview } = await fixture();
  await screen.findByRole("list", { name: "Your connections" });
  expect(onOverview).toHaveBeenLastCalledWith({
    kind: "filled",
    items: [
      { key: "attention", label: "1 needs attention" },
      { key: "connected", label: "2 connected" },
    ],
  });
});

it("disconnects after confirmation and re-reads the list", async () => {
  const { request } = await fixture();
  await userEvent.click(
    await screen.findByRole("button", { name: "Disconnect Slack" }),
  );
  const dialog = await screen.findByRole("alertdialog");
  request.mockClear();
  await userEvent.click(
    within(dialog).getByRole("button", { name: "Disconnect" }),
  );
  await waitFor(() =>
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument(),
  );
  expect(
    request.mock.calls.map(([input]) => input.url.split("/").at(-1)),
  ).toEqual(["delete-oauth-extension", "list-oauth-extensions"]);
});

it("drops a confirmation when the sign-in changes, so it never disconnects another account", async () => {
  const { request, session } = await fixture();
  await userEvent.click(
    await screen.findByRole("button", { name: "Disconnect Slack" }),
  );
  await screen.findByRole("alertdialog");
  act(() => session.signOut());
  await act(() => session.signIn());
  await screen.findByRole("list", { name: "Your connections" });
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  expect(
    request.mock.calls.some(([input]) =>
      input.url.endsWith("/delete-oauth-extension"),
    ),
  ).toBe(false);
});

it("keeps a loaded list when a re-read fails", async () => {
  const { request, store } = await fixture();
  await screen.findByRole("list", { name: "Your connections" });
  request.mockResolvedValueOnce({ status: 503, headers: {}, body: "" });
  await store.refresh();
  expect(
    await screen.findByText(/Couldn’t refresh connections/),
  ).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(
    screen.getByRole("list", { name: "Your connections" }),
  ).toBeInTheDocument();
});

it("says so when the browser can't open", async () => {
  const { openPage } = await fixture();
  openPage.mockRejectedValueOnce(new Error("no browser"));
  await userEvent.click(
    await screen.findByRole("button", { name: "Reconnect Jira" }),
  );
  expect(
    await screen.findByText("Couldn’t open your browser"),
  ).toBeInTheDocument();
});

it("shows the error when Try again fails after the routes were refused", async () => {
  const { request, onOverview } = await fixture({
    status: 404,
    headers: {},
    body: "Not Found",
  });
  await screen.findByText(/Connections aren’t available for this account/);
  request.mockResolvedValueOnce({ status: 500, headers: {}, body: "" });
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Couldn’t load connections",
  );
  expect(onOverview).toHaveBeenLastCalledWith({ kind: "failed" });
});

it("stops re-reading on its own when the service refuses the routes", async () => {
  const { request, onOverview } = await fixture({
    status: 404,
    headers: {},
    body: "Not Found",
  });
  expect(
    await screen.findByText("Connections aren’t available for this account."),
  ).toBeInTheDocument();
  expect(onOverview).toHaveBeenLastCalledWith({ kind: "unavailable" });
  window.dispatchEvent(new Event("focus"));
  expect(request).toHaveBeenCalledTimes(1);
});
