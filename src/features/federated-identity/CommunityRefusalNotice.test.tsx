// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import type { CommunityRefusal } from "../relay/http-admission";
import { federatedFixture } from "./testing";
import {
  createRecovery,
  RECOVERY_NOTICE_DELAY_MS,
  type RecoverySource,
} from "../relay/recovery";
import {
  CommunityRecoveryNotice,
  CommunityRefusalNotice,
} from "./CommunitySignIn";
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function mount(
  refusal: CommunityRefusal,
  identity?: ReturnType<typeof federatedFixture>["service"],
) {
  const retry = vi.fn();
  render(
    <ToastProvider>
      {/* The page behind the stack, where focus returns from a notice. */}
      <button type="button">Page</button>
      <CommunityRefusalNotice
        refusal={refusal}
        identity={identity}
        retry={retry}
        relay="wss://relay.example"
      />
    </ToastProvider>,
  );
  screen.getByRole("button", { name: "Page" }).focus();
  return retry;
}
const notice = (name: string) => screen.findByRole("dialog", { name });
const buttons = (dialog: HTMLElement) =>
  [...dialog.querySelectorAll("button")].map((button) => button.textContent);

it("offers only the community server's sign-in when signed out, then retries", async () => {
  const h = federatedFixture();
  const retry = mount("sign-in", h.service);
  const dialog = await notice("Sign in to open this community");
  expect(dialog).toHaveAccessibleDescription(
    "This community needs your builderlab.example sign-in.",
  );
  // Try again would repeat the same refused request.
  expect(buttons(dialog)).toEqual(["Sign in with builderlab.example"]);
  await userEvent
    .setup()
    .click(
      screen.getByRole("button", { name: "Sign in with builderlab.example" }),
    );
  expect(h.service.signIn).toHaveBeenCalledOnce();
  expect(retry).toHaveBeenCalledOnce();
});

it("asks an expired sign-in the same way, and a sign-in in progress can be canceled", async () => {
  const h = federatedFixture();
  h.publish({ status: "reauthentication-required" });
  mount("sign-in", h.service);
  await notice("Sign in to open this community");
  h.publish({ status: "signing-in" });
  await userEvent
    .setup()
    .click(await screen.findByRole("button", { name: "Cancel sign-in" }));
  expect(h.service.cancelSignIn).toHaveBeenCalledOnce();
});

// The relay rejected evidence from a session Buzz still holds: signing in
// again means signing out of that server first, whatever its status says.
it("checks a saved sign-in once before signing in again", async () => {
  const h = federatedFixture();
  h.publish({ status: "signed-in", email: "a@example.com" });
  const retry = mount("sign-in", h.service);
  const dialog = await notice("Sign in to open this community");
  expect(buttons(dialog)).toEqual(["Sign in again"]);
  const user = userEvent.setup();
  // The refusal may be a request sent without the saved sign-in: ask the
  // server again and retry, without signing out or opening the browser.
  await user.click(screen.getByRole("button", { name: "Sign in again" }));
  await waitFor(() => expect(retry).toHaveBeenCalledOnce());
  expect(h.service.askAgain).toHaveBeenCalledWith("wss://relay.example");
  expect(h.service.signOut).not.toHaveBeenCalled();
  expect(h.service.signIn).not.toHaveBeenCalled();
  // Refused again with the same session: now it signs out and in.
  cleanup();
  mount("sign-in", h.service);
  await user.click(
    within(await notice("Sign in to open this community")).getByRole("button", {
      name: "Sign in again",
    }),
  );
  await waitFor(() => expect(h.service.signIn).toHaveBeenCalledOnce());
  expect(h.service.signOut).toHaveBeenCalledOnce();
  expect(h.service.askAgain).toHaveBeenCalledOnce();
});

it("never signs out on a second click before the check's retry is refused", async () => {
  const h = federatedFixture();
  h.publish({ status: "signed-in", email: "a@example.com", revision: "held" });
  let answer = () => {};
  vi.mocked(h.service.askAgain).mockImplementation(
    () => new Promise<void>((resolve) => (answer = resolve)),
  );
  const retry = vi.fn();
  const notice = (attempt: number) => (
    <ToastProvider>
      <CommunityRefusalNotice
        refusal="sign-in"
        identity={h.service}
        retry={retry}
        relay="wss://relay.example"
        attempt={attempt}
      />
    </ToastProvider>
  );
  const view = render(notice(1));
  const user = userEvent.setup();
  await user.click(
    await screen.findByRole("button", { name: "Sign in again" }),
  );
  // A fast second click lands on a button that waits for the check.
  const waiting = screen.getByRole("button", {
    name: "Checking your sign-in…",
  });
  expect(waiting).toBeDisabled();
  fireEvent.click(waiting);
  fireEvent.click(waiting);
  answer();
  await waitFor(() => expect(retry).toHaveBeenCalledOnce());
  // The retry has not been refused yet: still waiting, still signed in.
  expect(
    screen.getByRole("button", { name: "Checking your sign-in…" }),
  ).toBeDisabled();
  expect(h.service.signOut).not.toHaveBeenCalled();
  // A fresh refusal of the retried attempt offers the sign-out.
  view.rerender(notice(2));
  await user.click(screen.getByRole("button", { name: "Sign in again" }));
  await waitFor(() => expect(h.service.signOut).toHaveBeenCalledOnce());
  expect(h.service.askAgain).toHaveBeenCalledOnce();
});

it("says plainly when this device has no sign-in for the community", async () => {
  mount("sign-in");
  const dialog = await notice(
    "This community needs a sign-in Buzz doesn’t support yet",
  );
  expect(dialog).toHaveAccessibleDescription(
    "Ask the community’s admin which Buzz version or server to use.",
  );
  expect(buttons(dialog)).toEqual([]);
});

it("offers another account where the community refused this one, and Check again", async () => {
  const h = federatedFixture();
  h.publish({ status: "signed-in", email: "bob@personal.example" });
  const retry = mount("access", h.service);
  const dialog = await notice("You don’t have access to this community");
  expect(dialog).toHaveAccessibleDescription(
    "This community didn’t accept bob@personal.example.",
  );
  expect(buttons(dialog)).toEqual(["Switch account", "Check again"]);
  await userEvent
    .setup()
    .click(screen.getByRole("button", { name: "Switch account" }));
  await waitFor(() => expect(retry).toHaveBeenCalledOnce());
  expect(h.service.signOut).toHaveBeenCalledOnce();
  expect(h.service.signIn).toHaveBeenCalledOnce();
});

it("keeps a switch's progress after it signs out, and offers Sign in once it's canceled", async () => {
  const h = federatedFixture();
  h.publish({ status: "signed-in", email: "bob@personal.example" });
  // The browser step stays open until it is canceled, as native's does.
  let finish: (() => void) | undefined;
  vi.mocked(h.service.signIn).mockImplementation(async () => {
    h.publish({ status: "signing-in" });
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    return h.service.snapshot();
  });
  vi.mocked(h.service.cancelSignIn).mockImplementation(async () => {
    h.publish({ status: "signed-out", email: null });
    finish?.();
  });
  const retry = mount("access", h.service);
  const user = userEvent.setup();
  await user.click(
    within(await notice("You don’t have access to this community")).getByRole(
      "button",
      { name: "Switch account" },
    ),
  );
  const dialog = await notice("You don’t have access to this community");
  await within(dialog).findByText("Switching your builderlab.example account…");
  await user.click(
    within(dialog).getByRole("button", { name: "Cancel sign-in" }),
  );
  await within(dialog).findByText(
    "Sign-in was canceled. Sign in when you’re ready.",
  );
  expect(buttons(dialog)).toEqual(["Sign in"]);
  expect(retry).not.toHaveBeenCalled();
  // Signing in from there finishes the switch and checks again.
  vi.mocked(h.service.signIn).mockImplementation(async () =>
    h.publish({ status: "signed-in", email: "bob@work.example" }),
  );
  await user.click(within(dialog).getByRole("button", { name: "Sign in" }));
  await waitFor(() => expect(retry).toHaveBeenCalledOnce());
});

it("leaves a key with no access to its admin, with Check again", async () => {
  const retry = mount("access");
  const dialog = await notice("You don’t have access to this community");
  expect(dialog).toHaveAccessibleDescription(
    "Ask the community’s admin to add you.",
  );
  expect(buttons(dialog)).toEqual(["Check again"]);
  await userEvent
    .setup()
    .click(screen.getByRole("button", { name: "Check again" }));
  expect(retry).toHaveBeenCalledOnce();
});

// Only the server's other communities that require NIP-FI rely on its
// account: one that doesn't is reached with the key alone. Signing in again
// names none, since the refused session no longer reaches them either.
it.each(["access", "sign-in"] as const)(
  "names the communities a switch affects only for Switch account (%s)",
  async (refusal) => {
    const h = federatedFixture();
    const authority = h.service.snapshot().authority;
    if (!authority) throw new Error("Fixture authority required");
    h.publish({
      status: "signed-in",
      email: "bob@personal.example",
      authority: { ...authority, communityHosts: ["*.relay.example"] },
    });
    // B's discovery is held: until it answers, B counts, so a quick switch
    // still warns about it.
    let discoverB: ((requires: boolean) => void) | undefined;
    const communityRequiresSignIn = vi.fn((relay: string) => {
      if (relay === "https://b.relay.example")
        return new Promise<boolean>((resolve) => {
          discoverB = resolve;
        });
      // A failed discovery counts too: that community may rely on the account.
      if (relay === "https://c.relay.example")
        return Promise.reject(
          new Error("Federated community discovery failed"),
        );
      return Promise.resolve(relay === "https://a.relay.example");
    });
    render(
      <ToastProvider>
        <CommunityRefusalNotice
          refusal={refusal}
          identity={{ ...h.service, communityRequiresSignIn }}
          retry={vi.fn()}
          relay="wss://self.relay.example"
          memberships={[
            { id: "wss://self.relay.example", name: "Self" },
            { id: "wss://a.relay.example", name: "A" },
            { id: "wss://b.relay.example", name: "B" },
            { id: "wss://c.relay.example", name: "C" },
            { id: "wss://elsewhere.example", name: "Elsewhere" },
          ]}
        />
      </ToastProvider>,
    );
    if (refusal === "access") {
      const dialog = await notice("You don’t have access to this community");
      try {
        expect(
          await within(dialog).findByText(
            "A, B, and C also use this account. Switching may change your access there.",
          ),
        ).toBeVisible();
      } finally {
        discoverB?.(false);
      }
      expect(
        await within(dialog).findByText(
          "A and C also use this account. Switching may change your access there.",
        ),
      ).toBeVisible();
      expect(
        communityRequiresSignIn.mock.calls.map(([relay]) => relay),
      ).toEqual([
        "https://a.relay.example",
        "https://b.relay.example",
        "https://c.relay.example",
      ]);
    } else {
      const dialog = await notice("Sign in to open this community");
      expect(buttons(dialog)).toEqual(["Sign in again"]);
      expect(dialog).not.toHaveTextContent(/also use|signs you out/);
      expect(communityRequiresSignIn).not.toHaveBeenCalled();
    }
  },
);

// A saved sign-in that secure storage or the clock keeps from being checked
// is retried on its own, but only the person can fix the cause.
it("says when secure storage or the clock holds up a connected community's saved sign-in", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const h = federatedFixture();
  const source: RecoverySource = {
    status: () => "failed",
    subscribe: () => () => {},
    retry() {},
  };
  const recovery = createRecovery([source]);
  render(<CommunityRecoveryNotice recovery={recovery} identity={h.service} />);
  act(() => {
    h.publish({ status: "unavailable", failure: "storage-unavailable" });
  });
  // Quiet until the recovery line shows.
  expect(screen.queryByText(/credential permissions/)).not.toBeInTheDocument();
  expect(screen.getByRole("status")).toBeEmptyDOMElement();
  await act(() => vi.advanceTimersByTimeAsync(RECOVERY_NOTICE_DELAY_MS + 100));
  // One live region, mounted before the trouble, says the cause and the
  // retry; the visible cause is not a second one.
  const announced = () => screen.getByRole("status");
  expect(announced()).toHaveTextContent(
    /credential permissions.*Retrying automatically\.$/,
  );
  expect(screen.getAllByText(/credential permissions/)).toHaveLength(2);
  // The network comes back by itself: only the retry is mentioned.
  act(() => {
    h.publish({ status: "unavailable", failure: "network-unavailable" });
  });
  expect(announced()).toHaveTextContent(
    /^Buzz is having trouble connecting\. Retrying automatically\.$/,
  );
  act(() => {
    h.publish({ status: "unavailable", failure: "clock-unavailable" });
  });
  expect(announced()).toHaveTextContent(/date and time settings/);
  recovery.dispose();
});
