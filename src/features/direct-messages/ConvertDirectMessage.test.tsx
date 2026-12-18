// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { finalizeEvent, getPublicKey, type EventTemplate } from "nostr-tools";
import { afterEach, assert, expect, it, vi } from "vitest";
import { createChannelDetails } from "../relay/channel-details";
import { validateDetailsTemplate } from "../relay/channel-details-protocol";
import type { ChannelMessage, ChannelSummary } from "../relay/contracts";
import type { RelayEvent } from "../relay/events";
import { PublishRejected } from "../relay/outbox";
import { createRelaySession } from "../relay/session";
import {
  conversionClaims,
  conversionDescription,
  conversionLine,
  withConversionLine,
} from "../messages/membership-rows";
import { continuesMessageGroup, isNoteRow } from "../messages/message-grouping";
import { lastEditableMessage } from "../messages/useMessageEdit";
import { useConversionLine } from "../messages/useConversionLine";
import {
  conversionNotice,
  IN_FLIGHT_MS,
  postConversionNotice,
  settleConversionNotices,
} from "../relay/conversion-notice";
import { foldMessages } from "../relay/fold";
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
  vi.useRealTimers();
  cleanup();
  for (const close of dispose.splice(0)) close();
});

function setup(
  supported = true,
  uncertain = false,
  { refuse = false, saving }: { refuse?: boolean; saving?: Promise<void> } = {},
) {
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
    if (refuse) {
      // Another member's conversion landed first.
      type = "stream";
      name = "theirs";
      throw new PublishRejected("only a DM can become a channel");
    }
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
  const sendHeld = (
    input: EventTemplate,
    hold: (id: string) => Promise<void>,
  ) => {
    const entry = { input, published: false };
    const id = `held-${held.push(entry) - 1}`;
    void hold(id).then(
      () => {
        entry.published = true;
      },
      () => {},
    );
    return id;
  };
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
    sendHeld,
    ...(saving
      ? {
          sendHeldWithReceipt: (
            input: EventTemplate,
            hold: (id: string) => Promise<void>,
          ) => ({ id: sendHeld(input, hold), persisted: saving }),
        }
      : {}),
    retry: vi.fn(),
    dismiss,
  };
  // The dialog watches the list for the conversation changing under it.
  let listed: ChannelSummary["channelType"] = "dm";
  const listeners = new Set<() => void>();
  const channels = {
    ...owner.session.channels,
    get: () => ({ id, channelType: listed }) as ChannelSummary,
    subscribeList: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const session = {
    ...owner.session,
    viewer,
    relayAuthor,
    channelDetails: details.capability,
    channels,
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
    list(next: ChannelSummary["channelType"]) {
      listed = next;
      for (const listener of listeners) listener();
    },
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
  expect(await details.conversionProof?.(id, command?.id ?? "")).toEqual({
    by: viewer,
    name: "launch",
  });
});

it("shows the conversion line only for the proven converter's message", () => {
  const row = (rowId: string, authorId: string) =>
    ({
      id: rowId,
      authorId,
      conversion: { command: "c".repeat(64) },
    }) as ChannelMessage;
  const rows = [row("spoof", others[0] ?? ""), row("real", viewer)];
  const proven = new Map([["c".repeat(64), { by: viewer, name: "launch" }]]);
  expect(conversionLine(rows, proven)).toEqual({ id: "real", name: "launch" });
  expect(conversionLine(rows, new Map())).toBeUndefined();
});

it("names the channel from the stored conversion, never from the message's own tag", () => {
  const command = "c".repeat(64);
  const event = finalizeEvent(
    {
      ...conversionNotice(id, command, "wrong-name"),
      created_at: 100,
    },
    key,
  );
  const [row] = foldMessages(id, relayAuthor, [event]);
  assert.exists(row);
  // The tag's name is not even kept.
  expect(row.conversion).toEqual({ command });
  const line = conversionLine(
    [row],
    new Map([[command, { by: viewer, name: "launch" }]]),
  );
  expect(line).toEqual({ id: event.id, name: "launch" });
  // One wording, with a colon, in the line and in the fallback message.
  const [marked] = withConversionLine([row], line);
  assert.exists(marked);
  expect(conversionDescription(marked, new Map(), viewer).text).toBe(
    "You changed this conversation to a private channel: launch",
  );
  // Unproven, it stays the ordinary message it is.
  expect(withConversionLine([row], undefined)).toEqual([row]);
  expect(isNoteRow(row)).toBe(false);
  expect(isNoteRow(marked)).toBe(true);
  expect(conversionNotice(id, command, "launch").content).toBe(
    "I changed this conversation to a private channel: launch",
  );
});

it("publishes the conversion only once its notice is in storage", async () => {
  const user = userEvent.setup();
  let stored = () => {};
  const saving = new Promise<void>((resolve) => {
    stored = resolve;
  });
  const { session, publish, held } = setup(true, false, { saving });
  render(<ConvertDirectMessage session={session} id={id} close={() => {}} />);
  await user.type(screen.getByRole("textbox", { name: /Name/ }), "launch");
  await user.click(screen.getByRole("button", { name: "Convert to channel" }));
  // Signed and queued, but its save is still running: nothing is published.
  await waitFor(() => expect(held).toHaveLength(1));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(publish).not.toHaveBeenCalled();
  stored();
  await waitFor(() => expect(publish).toHaveBeenCalledOnce());
  await waitFor(() => expect(held[0]?.published).toBe(true));
});

it("converts nothing when its notice cannot be saved, and offers another try", async () => {
  const user = userEvent.setup();
  const saving = Promise.reject(new Error("disk full"));
  saving.catch(() => {});
  const { session, publish, held, dismiss } = setup(true, false, { saving });
  const close = vi.fn();
  render(<ConvertDirectMessage session={session} id={id} close={close} />);
  await user.type(screen.getByRole("textbox", { name: /Name/ }), "launch");
  await user.click(screen.getByRole("button", { name: "Convert to channel" }));
  expect(await screen.findByText(/nothing was converted/)).toBeVisible();
  // The conversion cannot be undone, so it was never published.
  expect(publish).not.toHaveBeenCalled();
  expect(held[0]?.published).toBe(false);
  expect(dismiss).toHaveBeenCalledWith("held-0");
  // Still open, with the button ready for another attempt.
  expect(close).not.toHaveBeenCalled();
  expect(
    screen.getByRole("button", { name: "Convert to channel" }),
  ).toBeEnabled();
});

it("closes when another member converted first, leaving no button that repeats the refusal", async () => {
  const user = userEvent.setup();
  const { session, held, dismiss } = setup(true, false, { refuse: true });
  const close = vi.fn();
  render(<ConvertDirectMessage session={session} id={id} close={close} />);
  await user.type(screen.getByRole("textbox", { name: /Name/ }), "launch");
  await user.click(screen.getByRole("button", { name: "Convert to channel" }));
  await waitFor(() => expect(close).toHaveBeenCalled());
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  // Refused, so its notice is dropped, not posted.
  expect(held[0]?.published).toBe(false);
  expect(dismiss).toHaveBeenCalledWith("held-0");
});

it("closes when the conversation becomes a channel while the dialog is open", async () => {
  const { session, publish, list } = setup();
  const close = vi.fn();
  render(<ConvertDirectMessage session={session} id={id} close={close} />);
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  list("stream");
  await waitFor(() => expect(close).toHaveBeenCalled());
  expect(publish).not.toHaveBeenCalled();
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
  const send = vi.fn((_input: EventTemplate) => "fresh");
  const dismiss = vi.fn(async (_id: string) => {});
  const settle = settleConversionNotices(
    {
      ready: async () => {},
      snapshot: () => [
        saved("landed", "c".repeat(64)),
        saved("lost", "d".repeat(64)),
      ],
      send,
      dismiss,
    },
    viewer,
    async (_channel, command) =>
      command === "c".repeat(64) ? { by: viewer } : undefined,
  );
  vi.useFakeTimers();
  // The landed one is sent at once, as a new copy: the saved one may be
  // older than the relay takes, and was never published. The missing one may
  // still be in flight from just before the restart, so it is kept and asked
  // about again.
  expect(await settle.again()).toBe(false);
  expect(send.mock.calls.map(([sent]) => sent.tags)).toEqual([
    [
      ["h", id],
      ["conversion", "c".repeat(64), "launch"],
    ],
  ]);
  expect(dismiss.mock.calls.map(([dropped]) => dropped)).toEqual(["landed"]);
  await vi.advanceTimersByTimeAsync(IN_FLIGHT_MS);
  expect(dismiss.mock.calls.map(([dropped]) => dropped)).toEqual([
    "landed",
    "lost",
  ]);
  settle.stop();
});

it("after a restart, sends a notice whose conversion shows up on a later read", async () => {
  const send = vi.fn((_input: EventTemplate) => "fresh");
  const dismiss = vi.fn(async (_id: string) => {});
  let landed = false;
  const settle = settleConversionNotices(
    {
      ready: async () => {},
      snapshot: () => [
        {
          held: true as const,
          delivery: "failed" as const,
          event: {
            id: "late",
            pubkey: viewer,
            created_at: 1,
            kind: 9,
            content: "",
            tags: [
              ["h", id],
              ["conversion", "c".repeat(64), "launch"],
            ],
          },
        },
      ],
      send,
      dismiss,
    },
    viewer,
    async () => (landed ? { by: viewer } : undefined),
  );
  // The first read finds no conversion yet: neither sent nor dropped.
  expect(await settle.again()).toBe(false);
  expect(send).not.toHaveBeenCalled();
  expect(dismiss).not.toHaveBeenCalled();
  // A refresh, once the relay has it, sends it exactly once.
  landed = true;
  expect(await settle.again()).toBe(true);
  expect(await settle.again()).toBe(true);
  expect(send).toHaveBeenCalledOnce();
  expect(dismiss.mock.calls.map(([dropped]) => dropped)).toEqual(["late"]);
  settle.stop();
});

it("posts a new copy of a notice whose held attempt timed out before the conversion was confirmed", () => {
  const command = "c".repeat(64);
  const template = conversionNotice(id, command, "launch");
  const queued = (eventId: string, delivery: "sending" | "failed") => ({
    held: true as const,
    delivery,
    event: { ...template, id: eventId, pubkey: viewer, created_at: 1 },
  });
  const run = (items: ReturnType<typeof queued>[]) => {
    const send = vi.fn((_input: EventTemplate) => "fresh");
    const dismiss = vi.fn(async (_id: string) => {});
    const hold = { id: "held", release: vi.fn(), refuse: vi.fn() };
    postConversionNotice(
      { snapshot: () => items, send, dismiss } as never,
      template,
      hold,
    );
    return { send, dismiss, hold };
  };
  // Still held: releasing it is all it needs.
  const live = run([queued("held", "sending")]);
  expect(live.hold.release).toHaveBeenCalledOnce();
  expect(live.send).not.toHaveBeenCalled();
  expect(live.dismiss).not.toHaveBeenCalled();
  // Timed out while held: releasing would send nothing, so a copy replaces it.
  const expired = run([queued("held", "failed")]);
  expect(expired.hold.release).not.toHaveBeenCalled();
  expect(expired.hold.refuse).toHaveBeenCalledOnce();
  expect(expired.send).toHaveBeenCalledExactlyOnceWith(template);
  expect(expired.dismiss).toHaveBeenCalledExactlyOnceWith("held");
  // A copy already on its way is the one: no second line.
  const copied = run([
    queued("held", "failed"),
    { ...queued("fresh", "sending"), held: undefined as never },
  ]);
  expect(copied.send).not.toHaveBeenCalled();
  expect(copied.dismiss).toHaveBeenCalledExactlyOnceWith("held");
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

it("still posts the notice when a retry under another name finds it already converted", async () => {
  const user = userEvent.setup();
  const { session, held, dismiss, publish } = setup(true, true);
  const close = vi.fn();
  render(<ConvertDirectMessage session={session} id={id} close={close} />);
  const name = screen.getByRole("textbox", { name: /Name/ });
  await user.type(name, "launch");
  await user.click(screen.getByRole("button", { name: "Convert to channel" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "may have gone through",
  );
  expect(held[0]?.published).toBe(false);
  // The first attempt did convert it. Trying again under another name is
  // told so, which says nothing against the first attempt's notice.
  await user.clear(name);
  await user.type(name, "other");
  await user.click(screen.getByRole("button", { name: "Convert to channel" }));
  await waitFor(() => expect(close).toHaveBeenCalled());
  expect(publish).toHaveBeenCalledOnce();
  await waitFor(() => expect(held[0]?.published).toBe(true));
  expect(dismiss).not.toHaveBeenCalled();
});

it("keeps the conversion line out of message groups and Up-arrow edit", () => {
  const command = "c".repeat(64);
  const fold = (content: string, at: number, tags: string[][]) =>
    foldMessages(id, relayAuthor, [
      finalizeEvent({ kind: 9, content, tags, created_at: at }, key),
    ])[0];
  const notice = fold("I changed…", 100, [
    ["h", id],
    ["conversion", command, "launch"],
  ]);
  const next = fold("welcome", 130, [["h", id]]);
  assert.exists(notice);
  assert.exists(next);
  const [line] = withConversionLine([notice], {
    id: notice.id,
    name: "launch",
  });
  assert.exists(line);
  // The converter's next message keeps its own header under the line.
  expect(continuesMessageGroup(line, next)).toBe(false);
  // Unproven, the two are one author's consecutive messages.
  expect(continuesMessageGroup(notice, next)).toBe(true);
  const composer = {
    viewer,
    outbox: { supports: () => true, snapshot: () => [] },
  } as unknown as Parameters<typeof lastEditableMessage>[0];
  // Up arrow passes over the notice, proven or not, to a real message.
  expect(lastEditableMessage(composer, [next, notice])?.id).toBe(next.id);
  expect(lastEditableMessage(composer, [notice])).toBeUndefined();
});

it("asks proofs only for real command ids, so junk tags cannot mask the line", () => {
  const row = (rowId: string, command: string) =>
    ({
      id: rowId,
      authorId: others[0],
      conversion: { command },
    }) as ChannelMessage;
  const real = { ...row("real", "c".repeat(64)), authorId: viewer };
  const claims = conversionClaims([
    row("a", "not-an-id"),
    row("b", "C".repeat(64)),
    row("c", "c".repeat(63)),
    real,
  ]);
  expect(claims).toEqual([{ command: "c".repeat(64), by: viewer }]);
});

it("asks again for an unproven conversion line when the relay can answer", async () => {
  const command = "c".repeat(64);
  let epoch = 0;
  const listeners = new Set<() => void>();
  let online = false;
  const conversionProof = vi.fn(async () => {
    if (!online) throw new Error("offline");
    return { by: viewer, name: "launch" };
  });
  const session = {
    channelDetails: {
      conversionProof,
      conversionProofEpoch: () => epoch,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  } as unknown as Parameters<typeof useConversionLine>[0];
  const rows = [
    { id: "real", authorId: viewer, conversion: { command } } as ChannelMessage,
  ];
  const { result } = renderHook(() => useConversionLine(session, id, rows));
  await waitFor(() => expect(conversionProof).toHaveBeenCalledOnce());
  // The failed read proves nothing, and is not remembered as an answer.
  expect(result.current).toBeUndefined();
  online = true;
  act(() => {
    epoch++;
    for (const listener of listeners) listener();
  });
  await waitFor(() =>
    expect(result.current).toEqual({ id: "real", name: "launch" }),
  );
});
