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
import {
  CONVERSION_WARNING,
  conversionNoticeTemplate,
  directMessageConversionTemplate,
  validateDetailsTemplate,
} from "../relay/channel-details-protocol";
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
  { refuse = false, messages = true } = {},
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
    async (
      filters: readonly { kinds?: readonly number[]; "#e"?: string[] }[],
    ) => {
      const [filter] = filters;
      if (filter?.kinds?.includes(9002))
        return stored.filter(
          (event) =>
            !filter["#e"] ||
            event.tags.some(
              ([tag, value]) =>
                tag === "e" && filter["#e"]?.includes(value ?? ""),
            ),
        );
      return [
        record(39000, [["name", name], ["t", type], ["private"]]),
        record(39001, type === "dm" ? [] : [["p", viewer, "owner"]]),
        record(
          39002,
          [viewer, ...others].map((member) => ["p", member]),
        ),
      ];
    },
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
    messages: messages ? { sign } : undefined,
    viewer,
    relayAuthor,
    directMessageConversion: supported,
    canAccess: () => true,
    acceptDiscovery: () => {},
  });
  const owner = createRelaySession(null);
  dispose.push(details.dispose, owner.dispose);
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
  // No outbox: the notice is never queued or sent on its own.
  const session = {
    ...owner.session,
    viewer,
    relayAuthor,
    channelDetails: details.capability,
    channels,
    outbox: undefined,
  } as unknown as Parameters<typeof ConvertDirectMessage>[0]["session"];
  return {
    session,
    sign,
    publish,
    stored,
    details: details.capability,
    list(next: ChannelSummary["channelType"]) {
      listed = next;
      for (const listener of listeners) listener();
    },
  };
}

const dm = (members: readonly string[]): ChannelSummary =>
  ({ id, name: "Group DM", channelType: "dm", members }) as ChannelSummary;
/** A conversion command carrying its signed notice, as the service builds it. */
const conversion = (
  name = "launch",
  change: (notice: EventTemplate) => EventTemplate = (notice) => notice,
  by = key,
) => {
  const notice = finalizeEvent(
    change({ ...conversionNoticeTemplate(id, name), created_at: 100 }),
    by,
  );
  return { notice, command: directMessageConversionTemplate(id, name, notice) };
};
const hex = (digit: string) => digit.repeat(64);

it("offers conversion for a group DM only where the relay supports it", () => {
  const { session } = setup();
  expect(canConvertDirectMessage(session, dm([viewer, ...others]))).toBe(true);
  expect(canConvertDirectMessage(session, dm([viewer, others[0] ?? ""]))).toBe(
    false,
  );
  expect(
    canConvertDirectMessage(setup(false).session, dm([viewer, ...others])),
  ).toBe(false);
  // The conversion carries the viewer's message, so it needs one signed.
  expect(
    canConvertDirectMessage(
      setup(true, false, { messages: false }).session,
      dm([viewer, ...others]),
    ),
  ).toBe(false);
});

it("converts a group DM in place with one write that carries the converter's notice", async () => {
  const user = userEvent.setup();
  const { session, sign, publish, details } = setup();
  const close = vi.fn();
  render(<ConvertDirectMessage session={session} id={id} close={close} />);
  const convert = screen.getByRole("button", { name: "Convert to channel" });
  expect(convert).toBeDisabled();
  await user.type(screen.getByRole("textbox", { name: /Name/ }), "launch");
  await user.click(convert);
  await waitFor(() => expect(close).toHaveBeenCalled());
  // The notice is signed first, then the conversion that carries it; only
  // the conversion is published.
  expect(sign.mock.calls.map(([template]) => template.kind)).toEqual([9, 9002]);
  expect(publish).toHaveBeenCalledOnce();
  const command = publish.mock.calls[0]?.[0];
  assert.exists(command);
  const notice = JSON.parse(command.content);
  expect(notice).toMatchObject({
    kind: 9,
    pubkey: viewer,
    tags: [
      ["h", id],
      ["conversion", "launch"],
    ],
  });
  // Older builds show its text, so it has to name the channel.
  expect(notice.content).toContain("launch");
  expect(command.tags).toEqual([
    ["h", id],
    ["name", "launch"],
    ["about", ""],
    ["channel_type", "stream"],
    ["e", notice.id],
  ]);
  // The stored conversion proves its signer wrote that message.
  expect(await details.conversionProof?.(id, notice.id)).toEqual({
    by: viewer,
    name: "launch",
  });
  expect(await details.conversionProof?.(id, hex("c"))).toBeUndefined();
});

it("admits a conversion only with exactly its own notice", () => {
  const good = conversion();
  expect(() => validateDetailsTemplate(good.command)).not.toThrow();
  const refused: EventTemplate[] = [
    // No notice, or a conversion that names another message.
    { ...good.command, content: "" },
    { ...good.command, tags: good.command.tags.slice(0, 4) },
    {
      ...good.command,
      tags: [...good.command.tags.slice(0, 4), ["e", hex("0")]],
    },
    // A notice for another name or another channel.
    {
      ...good.command,
      tags: good.command.tags.map((tag) =>
        tag[0] === "name" ? ["name", "other"] : tag,
      ),
    },
    conversion("launch", (notice) => ({
      ...notice,
      tags: [["h", id.replace(/1/g, "2")], notice.tags[1] ?? []],
    })).command,
    // A notice that mentions, replies, attaches or runs long.
    ...[
      ["p", others[0] ?? ""],
      ["e", hex("0")],
      ["imeta", "url https://example.com/a.png"],
    ].map(
      (extra) =>
        conversion("launch", (notice) => ({
          ...notice,
          tags: [...notice.tags, extra],
        })).command,
    ),
    conversion("launch", (notice) => ({
      ...notice,
      content: "x".repeat(2049),
    })).command,
    conversion("launch", (notice) => ({ ...notice, kind: 1 })).command,
    // Anything after the notice.
    { ...good.command, tags: [...good.command.tags, ["visibility", "open"]] },
  ];
  // The limit counts bytes: a name in a four-byte script at the longest a
  // channel name may be still converts, and a longer notice does not.
  const emoji = "😀".repeat(120);
  expect(() =>
    validateDetailsTemplate(conversion(emoji).command),
  ).not.toThrow();
  refused.push(
    conversion("launch", (notice) => ({
      ...notice,
      content: "😀".repeat(513),
    })).command,
  );
  for (const command of refused)
    expect(() => validateDetailsTemplate(command), command.content).toThrow();
  // The notice is the signer's own, with its text as signed.
  expect(() => validateDetailsTemplate(good.command, viewer)).not.toThrow();
  expect(() => validateDetailsTemplate(good.command, others[0])).toThrow();
  expect(() =>
    validateDetailsTemplate({
      ...good.command,
      content: good.command.content.replace("I changed", "We changed"),
    }),
  ).toThrow();
  // Only a conversion has content.
  expect(() =>
    validateDetailsTemplate({
      ...good.command,
      tags: good.command.tags.slice(0, 3),
    }),
  ).toThrow();
});

it("proves nothing from a conversion that carries someone else's message", async () => {
  const { stored, details } = setup();
  // Signed by the viewer, carrying a notice another member signed.
  const theirs = conversion("launch", undefined, new Uint8Array(32).fill(4));
  stored.push(finalizeEvent({ ...theirs.command, created_at: 100 }, key));
  expect(await details.conversionProof?.(id, theirs.notice.id)).toBeUndefined();
});

it("shows the conversion line only for the proven converter's message", () => {
  const row = (rowId: string, authorId: string) =>
    ({ id: rowId, authorId, conversion: {} }) as ChannelMessage;
  const rows = [row(hex("a"), others[0] ?? ""), row(hex("b"), viewer)];
  const proven = new Map([[hex("b"), { by: viewer, name: "launch" }]]);
  expect(conversionLine(rows, proven)).toEqual({
    id: hex("b"),
    name: "launch",
  });
  expect(conversionLine(rows, new Map())).toBeUndefined();
  // A proof for another author's message is not theirs to show.
  expect(
    conversionLine(rows, new Map([[hex("a"), { by: viewer, name: "launch" }]])),
  ).toBeUndefined();
});

it("names the channel from the stored conversion, never from the message's own tag", () => {
  const event = finalizeEvent(
    { ...conversionNoticeTemplate(id, "wrong-name"), created_at: 100 },
    key,
  );
  const [row] = foldMessages(id, relayAuthor, [event]);
  assert.exists(row);
  // The tag's name is not even kept.
  expect(row.conversion).toEqual({});
  const line = conversionLine(
    [row],
    new Map([[event.id, { by: viewer, name: "launch" }]]),
  );
  expect(line).toEqual({ id: event.id, name: "launch" });
  const [marked] = withConversionLine([row], line);
  assert.exists(marked);
  // The line names the channel the conversion signed.
  const shown = conversionDescription(marked, new Map(), viewer).text;
  expect(shown).toContain("launch");
  expect(shown).not.toContain("wrong-name");
  // Unproven, it stays the ordinary message it is.
  expect(withConversionLine([row], undefined)).toEqual([row]);
  expect(isNoteRow(row)).toBe(false);
  expect(isNoteRow(marked)).toBe(true);
});

it("closes when another member converted first, leaving no button that repeats the refusal", async () => {
  const user = userEvent.setup();
  const { session, publish } = setup(true, false, { refuse: true });
  const close = vi.fn();
  render(<ConvertDirectMessage session={session} id={id} close={close} />);
  await user.type(screen.getByRole("textbox", { name: /Name/ }), "launch");
  await user.click(screen.getByRole("button", { name: "Convert to channel" }));
  await waitFor(() => expect(close).toHaveBeenCalled());
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  // Refused whole: the notice went nowhere else.
  expect(publish).toHaveBeenCalledOnce();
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

it("checks, without converting twice, when the answer to a conversion was lost", async () => {
  const user = userEvent.setup();
  const { session, publish, stored } = setup(true, true);
  const close = vi.fn();
  const converted = vi.fn();
  render(
    <ConvertDirectMessage
      session={session}
      id={id}
      close={close}
      onConverted={converted}
    />,
  );
  await user.type(screen.getByRole("textbox", { name: /Name/ }), "launch");
  await user.click(screen.getByRole("button", { name: "Convert to channel" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "may have gone through",
  );
  // It did: converting again finds the stored conversion and its notice.
  await user.click(screen.getByRole("button", { name: "Convert to channel" }));
  await waitFor(() => expect(close).toHaveBeenCalled());
  expect(publish).toHaveBeenCalledOnce();
  expect(stored).toHaveLength(1);
  // Reported as the viewer's own conversion, not somebody else's.
  expect(converted).toHaveBeenCalledOnce();
});

it("says it is already converted when a retry uses another name", async () => {
  const user = userEvent.setup();
  const { session, publish } = setup(true, true);
  const close = vi.fn();
  const converted = vi.fn();
  render(
    <ConvertDirectMessage
      session={session}
      id={id}
      close={close}
      onConverted={converted}
    />,
  );
  const name = screen.getByRole("textbox", { name: /Name/ });
  await user.type(name, "launch");
  await user.click(screen.getByRole("button", { name: "Convert to channel" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "may have gone through",
  );
  await user.clear(name);
  await user.type(name, "other");
  await user.click(screen.getByRole("button", { name: "Convert to channel" }));
  await waitFor(() => expect(close).toHaveBeenCalled());
  expect(publish).toHaveBeenCalledOnce();
  expect(converted).not.toHaveBeenCalled();
});

it("keeps the conversion line out of message groups and Up-arrow edit", () => {
  const fold = (content: string, at: number, tags: string[][]) =>
    foldMessages(id, relayAuthor, [
      finalizeEvent({ kind: 9, content, tags, created_at: at }, key),
    ])[0];
  const notice = fold("I changed…", 100, [
    ["h", id],
    ["conversion", "launch"],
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

it("asks proofs only for a few stored messages, so tagged messages cannot ask without limit", () => {
  const row = (rowId: string, tagged = true) =>
    ({
      id: rowId,
      authorId: others[0],
      ...(tagged ? { conversion: {} } : {}),
    }) as ChannelMessage;
  expect(
    conversionClaims([
      row("local-draft"),
      row(hex("a"), false),
      row(hex("b")),
      row(hex("c")),
      row(hex("d")),
      row(hex("e")),
    ]),
  ).toEqual([hex("b"), hex("c"), hex("d")]);
});

it("asks again for an unproven conversion line when the relay can answer", async () => {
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
    { id: hex("c"), authorId: viewer, conversion: {} } as ChannelMessage,
  ];
  const { result } = renderHook(() => useConversionLine(session, id, rows));
  // The failed read proves nothing, and is not remembered as an answer.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  expect(result.current).toBeUndefined();
  online = true;
  act(() => {
    epoch++;
    for (const listener of listeners) listener();
  });
  await waitFor(() =>
    expect(result.current).toEqual({ id: hex("c"), name: "launch" }),
  );
});

it("shows the conversion line when the relay answers after a read that was cut short", async () => {
  const { notice, command } = conversion("launch");
  const stored = finalizeEvent(command, key);
  let reads = 0;
  // The first read never answers: the connection is still recovering.
  const read = async (_: unknown, { signal }: { signal: AbortSignal }) => {
    if (reads++) return [stored];
    return new Promise<never>((_resolve, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason)),
    );
  };
  const details = createChannelDetails({
    reader: { read } as never,
    viewer,
    relayAuthor,
    canAccess: () => true,
    acceptDiscovery: () => {},
  });
  dispose.push(details.dispose);
  const session = { channelDetails: details.capability } as Parameters<
    typeof useConversionLine
  >[0];
  const rows = [
    { id: notice.id, authorId: viewer, conversion: {} } as ChannelMessage,
  ];
  const { result } = renderHook(() => useConversionLine(session, id, rows));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  expect(result.current).toBeUndefined();
  // The relay can answer while the first read is still waiting.
  act(() => details.retryConversionProofs());
  await waitFor(() =>
    expect(result.current).toEqual({ id: notice.id, name: "launch" }),
  );
});

it("warns about history in one sentence: before converting, in the notice, and on its line", () => {
  const { session } = setup();
  render(<ConvertDirectMessage session={session} id={id} close={() => {}} />);
  // Before: the person deciding reads it in the dialog.
  expect(screen.getByRole("dialog")).toHaveAccessibleDescription(
    expect.stringContaining(CONVERSION_WARNING),
  );
  // After: every member reads it, on builds that show the message as it was
  // signed and on builds that show the line in its place.
  const event = finalizeEvent(
    { ...conversionNoticeTemplate(id, "launch"), created_at: 100 },
    key,
  );
  expect(event.content.endsWith(CONVERSION_WARNING)).toBe(true);
  const [row] = foldMessages(id, relayAuthor, [event]);
  assert.exists(row);
  const [marked] = withConversionLine([row], { id: event.id, name: "launch" });
  assert.exists(marked);
  const shown = conversionDescription(marked, new Map(), viewer).text;
  expect(shown.endsWith(CONVERSION_WARNING)).toBe(true);
  expect(shown).toContain("launch");
});
