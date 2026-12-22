// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { stubAvatarBrowserApis } from "../../features/agents/avatar-testing";
import { connectSignedTransport } from "../../features/relay/transport";
import { nativeSocket } from "../../features/relay/native-socket";
import { hostSigner } from "../../features/relay/testing";
import { federatedFixture } from "../../features/federated-identity/testing";
import { fixture, owners } from "./sidebar-testing";

vi.mock("@tauri-apps/api/core", () => ({
  Channel: class {},
  invoke: vi.fn(),
}));
stubAvatarBrowserApis();
afterEach(() => {
  cleanup();
  for (const owner of owners.splice(0)) owner.dispose();
  localStorage.clear();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

/** A protected community whose transport was handed back before NIP-FI
 * admission, as native discovery and local-key restore do: the relay's
 * refusal arrives later, on the live socket. */
async function refusedLive(refusal: string) {
  // HTTP reads still reach the relay while its live socket is refused. With
  // no answer, the visibility read fails and raises its own alert.
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === "https://relay.test/query") return Response.json([]);
      throw new Error(`Unexpected request: ${url}`);
    }),
  );
  let connects = 0;
  vi.mocked(invoke).mockImplementation((command) => {
    if (command !== "relay_socket_connect") return Promise.resolve();
    return ++connects === 1 ? Promise.reject(refusal) : new Promise(() => {});
  });
  const identity = federatedFixture();
  const transport = await connectSignedTransport(
    hostSigner(),
    "https://relay.test",
    "e".repeat(64),
    nativeSocket,
  );
  const f = fixture(
    true,
    false,
    undefined,
    undefined,
    0,
    undefined,
    undefined,
    {
      transport,
      federatedIdentity: identity.service,
    },
  );
  await waitFor(() => expect(f.session.live.snapshot().status).toBe("error"));
  return { f, identity, connects: () => connects };
}

it("offers explicit sign-in when the live socket refuses a protected community", async () => {
  const h = await refusedLive("Federated sign-in is required");
  // The cached channel list stays; nothing signs in on its own.
  expect(screen.getByLabelText("Solo", { selector: "summary" })).toBeVisible();
  expect(
    await screen.findByText(
      "This community requires builderlab.example sign-in.",
    ),
  ).toBeVisible();
  expect(h.identity.service.signIn).not.toHaveBeenCalled();
  expect(h.connects()).toBe(1);
  await userEvent.setup().click(
    await screen.findByRole("button", {
      name: "Sign in with builderlab.example",
    }),
  );
  expect(h.identity.service.signIn).toHaveBeenCalledOnce();
  // A completed sign-in reconnects the live socket with the new session.
  await waitFor(() => expect(h.connects()).toBe(2));
});

/** Try again is the relay's person-initiated retry (it asks the issuer
 * again; see service.test.ts), which retries every failed source, the live
 * socket among them. */
async function tryAgainReconnects(h: Awaited<ReturnType<typeof refusedLive>>) {
  const tryAgain = vi
    .spyOn(h.f.relay, "tryAgain")
    .mockImplementation(() => h.f.session.recovery?.retryAll());
  await userEvent
    .setup()
    .click(screen.getByRole("button", { name: "Try again" }));
  expect(tryAgain).toHaveBeenCalledOnce();
  await waitFor(() => expect(h.connects()).toBe(2));
}

it.each([
  ["binding-mismatch", "identity link"],
  ["authorization-denied", "administrator"],
])("shows %s recovery from the live socket", async (refusal, text) => {
  const h = await refusedLive(refusal);
  expect(await screen.findByRole("alert")).toHaveTextContent(text);
  expect(
    screen.queryByRole("button", { name: "Sign in with builderlab.example" }),
  ).toBeNull();
  // An administrator may have fixed it since: nothing retries on its own.
  expect(h.connects()).toBe(1);
  await tryAgainReconnects(h);
});

it.each([
  "adapter-refused",
  "grant-refused",
  "invalid-response",
  "sign-in-again",
  "invalid-dpop-proof",
])(
  "explains a %s issuer refusal and offers Try again, not sign-in",
  async (refusal) => {
    const h = await refusedLive(refusal);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Buzz couldn’t confirm your organization sign-in for this community. Try again. If it keeps happening, contact your administrator.",
    );
    expect(
      screen.getByLabelText("Solo", { selector: "summary" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Sign in with builderlab.example" }),
    ).toBeNull();
    expect(h.connects()).toBe(1);
    await tryAgainReconnects(h);
  },
);

it("asks for a recent sign-in on fresh-authentication-required, with no Try again", async () => {
  const h = await refusedLive("fresh-authentication-required");
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "builderlab.example needs you to sign in again to continue.",
  );
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  expect(h.identity.service.signIn).not.toHaveBeenCalled();
  await userEvent
    .setup()
    .click(
      screen.getByRole("button", { name: "Sign in with builderlab.example" }),
    );
  expect(h.identity.service.signIn).toHaveBeenCalledOnce();
  await waitFor(() => expect(h.connects()).toBe(2));
});

it("offers no Try again for a live refusal that sign-in fixes", async () => {
  await refusedLive("Federated sign-in is required");
  expect(
    await screen.findByRole("button", {
      name: "Sign in with builderlab.example",
    }),
  ).toBeVisible();
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
});
