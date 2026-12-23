// @vitest-environment jsdom
import "../../../tests/sonner-dom";
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import userEvent from "@testing-library/user-event";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import { createRelaySession } from "../relay/session";
import { PublishRejected } from "../relay/outbox";
import type { LiveCallbacks } from "../relay/live";
import type { RelayEvent } from "../relay/events";
import type { RelayData } from "../relay/service";
import {
  keypair,
  message,
  roster,
  completeHeads,
  flush,
  scriptedTransport,
  signed,
} from "../relay/testing";
import { MessageRow } from "./MessageRow";
import { ReportMessageProvider } from "./ReportMessageDialog";

const viewer = keypair(),
  other = keypair(),
  relay = keypair();
const root = message(other, "c", "Report me", 1);
const owners: { dispose(): void }[] = [];
// The selected community, as the app's relay service reports it.
let selected: unknown;
const listeners = new Set<() => void>();
const selection = {
  snapshot: () => ({ session: selected }),
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
} as unknown as Pick<RelayData, "snapshot" | "subscribe">;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  listeners.clear();
  for (const owner of owners.splice(0)) owner.dispose();
});

const Providers = ({ children }: { children: ReactNode }) => (
  <ToastProvider>
    <ReportMessageProvider relay={selection}>{children}</ReportMessageProvider>
  </ToastProvider>
);

async function mount(publish: (event: RelayEvent) => Promise<void>) {
  let live: LiveCallbacks | undefined;
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
  const owner = createRelaySession(
    {
      ...wire.transport,
      writer: { sign: async (template) => signed(viewer, template), publish },
      subscribe(callbacks) {
        live = callbacks;
        return { update() {}, retry() {}, dispose() {} };
      },
    },
    { outboxStorage: { load: () => [], save() {} } },
  );
  owners.push(owner);
  selected = owner.session;
  owner.session.channels.ensure("c");
  live?.receive([roster(relay, "c", [viewer.pubkey], 1), root]);
  completeHeads(wire, relay, [root]);
  await flush();
  const row = owner.session.channels.window("c").rows[0];
  if (!row) throw new Error("Missing row");
  const view = render(
    <MessageRow
      row={row}
      session={owner.session}
      profile={undefined}
      media={() => undefined}
      onOpenLink={() => false}
      day={false}
      retry={undefined}
    />,
    { wrapper: Providers },
  );
  // A virtualized list evicts rows, and regrouping or a pane switch replaces
  // them; any of these unmounts the row that opened the report.
  return {
    removeRow: () => view.rerender(null),
    // A notification or buzz:// link can switch community under the modal.
    switchCommunity: () =>
      act(() => {
        selected = {};
        for (const listener of listeners) listener();
      }),
  };
}

it("keeps coarse-pointer entry on the dialog until a reason is chosen", async () => {
  vi.stubGlobal("matchMedia", (media: string) => ({
    matches: media === "(pointer: coarse)",
    media,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => true,
  }));
  const publish = vi.fn(async () => {});
  const user = userEvent.setup();
  await mount(publish);
  await user.click(
    screen.getByRole("button", { name: "More message actions" }),
  );
  await user.click(await screen.findByRole("menuitem", { name: "Report" }));
  const dialog = await screen.findByRole("dialog", { name: "Report message" });
  await waitFor(() => expect(document.activeElement).toBe(dialog));
  const reason = screen.getByRole("radio", { name: "Spam" });
  expect(reason.getAttribute("aria-checked")).toBe("false");
  await user.click(reason);
  expect(reason.getAttribute("aria-checked")).toBe("true");
  expect(publish).not.toHaveBeenCalled();
});

it("reports from the message menu, keeps input after failure and after its row unmounts, and confirms success", async () => {
  const user = userEvent.setup();
  let settle!: (error?: Error) => void;
  const publish = vi.fn(
    (_event: RelayEvent) =>
      new Promise<void>((resolve, reject) => {
        settle = (error) => (error ? reject(error) : resolve());
      }),
  );
  const h = await mount(publish);
  await user.click(
    screen.getByRole("button", { name: "More message actions" }),
  );
  await user.click(await screen.findByRole("menuitem", { name: "Report" }));
  const dialog = await screen.findByRole("dialog", { name: "Report message" });
  await waitFor(() =>
    expect(document.activeElement).toBe(
      screen.getByRole("radio", { name: "Spam" }),
    ),
  );
  const submit = screen.getByRole("button", { name: "Submit report" });
  expect(submit.hasAttribute("disabled")).toBe(true);
  await user.click(screen.getByRole("radio", { name: "Spam" }));
  await user.type(
    screen.getByRole("textbox", { name: "Additional context (optional)" }),
    "repeated links",
  );
  await user.click(submit);
  await waitFor(() => expect(publish).toHaveBeenCalledOnce());
  expect(submit.getAttribute("aria-busy")).toBe("true");
  expect(
    screen.getByRole("button", { name: "Cancel" }).hasAttribute("disabled"),
  ).toBe(true);
  settle(new PublishRejected("blocked"));
  expect((await screen.findByRole("alert")).textContent).toContain(
    "Failed to submit report",
  );
  h.removeRow();
  expect(document.querySelector(`[data-message-id="${root.id}"]`)).toBeNull();
  expect(dialog.isConnected).toBe(true);
  expect(
    (
      screen.getByRole("textbox", {
        name: "Additional context (optional)",
      }) as HTMLTextAreaElement
    ).value,
  ).toBe("repeated links");
  await user.click(submit);
  await waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
  expect(publish.mock.calls[1]?.[0]).toMatchObject({
    kind: 1984,
    content: "repeated links",
    tags: [
      ["p", other.pubkey],
      ["e", root.id, "spam"],
    ],
  });
  settle();
  await waitFor(() =>
    expect(screen.queryByRole("dialog", { name: "Report message" })).toBeNull(),
  );
  expect(
    await screen.findByText("Report submitted to community moderators"),
  ).toBeTruthy();
});

it("starts each report with an empty form, returns focus, and closes when the community changes", async () => {
  const user = userEvent.setup();
  const h = await mount(async () => {});
  const trigger = screen.getByRole("button", { name: "More message actions" });
  await user.click(trigger);
  await user.click(await screen.findByRole("menuitem", { name: "Report" }));
  await user.click(await screen.findByRole("radio", { name: "Other" }));
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() =>
    expect(screen.queryByRole("dialog", { name: "Report message" })).toBeNull(),
  );
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  await user.click(trigger);
  await user.click(await screen.findByRole("menuitem", { name: "Report" }));
  expect(
    (
      (await screen.findByRole("radio", { name: "Other" })) as HTMLElement
    ).getAttribute("aria-checked"),
  ).toBe("false");
  h.switchCommunity();
  expect(screen.queryByRole("dialog", { name: "Report message" })).toBeNull();
});
