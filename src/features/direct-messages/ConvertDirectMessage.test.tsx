// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { finalizeEvent, getPublicKey, type EventTemplate } from "nostr-tools";
import { afterEach, expect, it, vi } from "vitest";
import { createChannelDetails } from "../relay/channel-details";
import { validateDetailsTemplate } from "../relay/channel-details-protocol";
import type { ChannelMessage, ChannelSummary } from "../relay/contracts";
import type { RelayEvent } from "../relay/events";
import { createRelaySession } from "../relay/session";
import { conversionLine } from "../messages/membership-rows";
import { settleConversionNotices } from "../relay/conversion-notice";
import {
  canConvertDirectMessage,
  ConvertDirectMessage,
} from "./ConvertDirectMessage";

const id = "11111111-1111-4111-8111-111111111111";
const key = new Uint8Array(32).fill(2);
const relayKey = new Uint8Array(32).fill(3);
const viewer = getPublicKey(key);
const relayAuthor = getPublicKey(relayKey);
const others = ["a".repeat(64), "b".repeat(64)];
const dispose: (() => void)[] = [];
afterEach(() => {
  cleanup();
  for (const close of dispose.splice(0)) close();
});

function setup(supported = true, uncertain = false) {
  let type = "dm";
  let name = "Group DM (3)";
  const stored: RelayEvent[] = [];
  const record = (kind: number, tags: string[][]) =>
    finalizeEvent(
      { kind, tags: [["d", id], ...tags], content: "", created_at: 100 },
      relayKey,
    );
  const read = vi.fn(
    async (filters: readonly { kinds?: readonly number[] }[]) =>
      filters[0]?.kinds?.includes(9002)
        ? stored
        : [
            record(39000, [["name", name], ["t", type], ["private"]]),
            record(39001, type === "dm" ? [] : [["p", viewer, "owner"]]),
            record(
              39002,
              [viewer, ...others].map((member) => ["p", member]),
            ),
          ],
  );
  const sign = vi.fn(async (template: EventTemplate) =>
    // A plain copy: the service hands over a structured clone.
    finalizeEvent(
      { ...template, tags: template.tags.map((tag) => [...tag]) },
      key,
    ),
  );
  const publish = vi.fn(async (event: RelayEvent) => {
    validateDetailsTemplate(event);
    stored.push(event);
    type = "stream";
    name = event.tags.find(([tag]) => tag === "name")?.[1] ?? name;
    // The relay stored it, but this device never heard back.
    if (uncertain) throw new Error("connection lost");
  });
  const details = createChannelDetails({
    reader: { read } as never,
    writer: { sign, publish },
    viewer,
    relayAuthor,
    directMessageConversion: supported,
    canAccess: () => true,
    acceptDiscovery: () => {},
  });
  const owner = createRelaySession(null);
  dispose.push(details.dispose, owner.dispose);
  const send = vi.fn((_input: EventTemplate | object) => "sent");
  // A held send: queued now, published only once its hold resolves.
  const held: { input: EventTemplate; published: boolean }[] = [];
  const dismiss = vi.fn(async (_id: string) => {});
  const outbox = {
    supports: () => true,
    ready: async () => {},
    snapshot: () =>
      held.map(({ input }, index) => ({
        held: true as const,
        delivery: "sending" as const,
        event: { ...input, id: `held-${index}`, pubkey: viewer },
      })),
    send,
    sendHeld: (input: EventTemplate, hold: (id: string) => Promise<void>) => {
      const entry = { input, published: false };
      const id = `held-${held.push(entry) - 1}`;
      void hold(id).then(
        () => {
          entry.published = true;
        },
        () => {},
      );
      return id;
    },
    retry: vi.fn(),
    dismiss,
  };
  const session = {
    ...owner.session,
    viewer,
    relayAuthor,
    channelDetails: details.capability,
    outbox,
  } as unknown as Parameters<typeof ConvertDirectMessage>[0]["session"];
  const prove = details.capability.conversionProof;
  if (prove)
    dispose.push(settleConversionNotices(outbox as never, viewer, prove).stop);
  return {
    session,
    publish,
    send,
    held,
    dismiss,
    details: details.capability,
  };
}

const dm = (members: readonly string[]): ChannelSummary =>
  ({ id, name: "Group DM", channelType: "dm", members }) as ChannelSummary;

it("offers conversion for a group DM only where the relay supports it", () => {
  const { session } = setup();
  expect(canConvertDirectMessage(session, dm([viewer, ...others]))).toBe(true);
  expect(canConvertDirectMessage(session, dm([viewer, others[0] ?? ""]))).toBe(
    false,
  );
  expect(
    canConvertDirectMessage(setup(false).session, dm([viewer, ...others])),
  ).toBe(false);
});

it("converts a group DM in place and posts the converter's notice", async () => {
  const user = userEvent.setup();
  const { session, publish, held, details } = setup();
  const close = vi.fn();
  render(<ConvertDirectMessage session={session} id={id} close={close} />);
  const convert = screen.getByRole("button", { name: "Convert to channel" });
  expect(convert).toBeDisabled();
  await user.type(screen.getByRole("textbox", { name: /Name/ }), "launch");
  await user.click(convert);
  await waitFor(() => expect(held[0]?.published).toBe(true));
  const command = publish.mock.calls[0]?.[0];
  expect(command?.tags).toEqual([
    ["h", id],
    ["name", "launch"],
    ["about", ""],
    ["channel_type", "stream"],
  ]);
  expect(held[0]?.input).toMatchObject({
    kind: 9,
    tags: [
      ["h", id],
      ["conversion", command?.id, "launch"],
    ],
  });
  // The stored command proves its signer converted this channel.
  expect(await details.conversionProof?.(id, command?.id ?? "")).toBe(viewer);
});

it("shows the conversion line only for the proven converter's message", () => {
  const row = (rowId: string, authorId: string) =>
    ({
      id: rowId,
      authorId,
      conversion: { command: "c".repeat(64), name: "launch" },
    }) as ChannelMessage;
  const rows = [row("spoof", others[0] ?? ""), row("real", viewer)];
  expect(conversionLine(rows, new Map([["c".repeat(64), viewer]]))).toBe(
    "real",
  );
  expect(conversionLine(rows, new Map())).toBeUndefined();
});

it("after a restart, sends a saved notice whose conversion landed and drops one whose did not", async () => {
  const saved = (eventId: string, command: string) => ({
    held: true as const,
    delivery: "failed" as const,
    event: {
      id: eventId,
      pubkey: viewer,
      created_at: 1,
      kind: 9,
      content: "",
      tags: [
        ["h", id],
        ["conversion", command, "launch"],
      ],
    },
  });
  const retry = vi.fn();
  const dismiss = vi.fn(async (_id: string) => {});
  const settle = settleConversionNotices(
    {
      ready: async () => {},
      snapshot: () => [
        saved("landed", "c".repeat(64)),
        saved("lost", "d".repeat(64)),
      ],
      retry,
      dismiss,
    },
    viewer,
    async (_channel, command) =>
      command === "c".repeat(64) ? viewer : undefined,
  );
  expect(await settle.again()).toBe(true);
  expect(retry.mock.calls.map(([sent]) => sent)).toEqual(["landed"]);
  expect(dismiss.mock.calls.map(([dropped]) => dropped)).toEqual(["lost"]);
});

it("still posts the notice when the dialog closes on an uncertain conversion that landed", async () => {
  const user = userEvent.setup();
  const { session, held, dismiss } = setup(true, true);
  render(<ConvertDirectMessage session={session} id={id} close={() => {}} />);
  await user.type(screen.getByRole("textbox", { name: /Name/ }), "launch");
  await user.click(screen.getByRole("button", { name: "Convert to channel" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "may have gone through",
  );
  // Uncertain: saved and held, neither published nor dropped.
  expect(held).toHaveLength(1);
  expect(held[0]?.published).toBe(false);
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(held[0]?.published).toBe(true));
  expect(dismiss).not.toHaveBeenCalled();
});
