import { describe, expect, it } from "vitest";
import type { RelayEvent } from "../../relay/events";
import type { ConversationWake, Trigger } from "../service";
import {
  type TurnPlace,
  turnContext,
  turnContextFor as forOwner,
} from "./turn";

const CHANNEL = "33333333-3333-4333-8333-333333333333";
const ROOT = "d".repeat(64);
const OWNER = "a".repeat(64);
const NOT_FLAT = () => false;
/** Turns of an agent whose owner is not the test event's signer, so a
 * mention or watch of it has no author unless a case says otherwise. */
const turnContextFor = (trigger: Trigger, place: Omit<TurnPlace, "owner">) =>
  forOwner(trigger, { owner: OWNER, ...place });
const event = (tags: string[][] = []): RelayEvent =>
  ({
    id: "c".repeat(64),
    pubkey: "e".repeat(64),
    created_at: 1793821398,
    kind: 9,
    tags: [["h", CHANNEL], ...tags],
    content: "hi",
    sig: "",
  }) as RelayEvent;
const wake: ConversationWake = {
  type: "attention",
  channel: CHANNEL,
  root: ROOT,
  text: "",
  id: "wake-1",
  at: 1,
};
const timer = { type: "timer", slug: "timer/a", spent: false } as Trigger;
/** NIP-OA test vector (owner secret 1, agent secret 2), as in
 * owner-attestation.test.ts: an agent key's event whose `auth` tag verifies. */
const NIP_OA = {
  owner: "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
  conditions: "kind=1&created_at<1713957000",
  sig: "8b7df2575caf0a108374f8471722b233c53f9ff827a8b0f91861966c3b9dd5cb2e189eae9f49d72187674c2f5bd244145e10ff86c9f257ffe65a1ee5f108b369",
  event: {
    pubkey: "c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5",
    kind: 1,
    created_at: 1713956400,
  },
} as const;

describe("turnContextFor", () => {
  it("describes a threaded mention by its signed message and thread root, and nothing else", async () => {
    const turn = await turnContextFor(
      {
        type: "mention",
        event: event([
          ["e", ROOT, "", "root"],
          ["e", "f".repeat(64), "", "reply"],
        ]),
      },
      { flat: NOT_FLAT },
    );
    expect(turn).toEqual({
      channel_id: CHANNEL,
      message_id: "c".repeat(64),
      thread_id: ROOT,
      trigger: "mention",
    });
    expect(Object.isFrozen(turn)).toBe(true);
  });

  it("lowercases uppercase thread roots and message IDs, as the contract requires, instead of failing", async () => {
    const upper = { ...event(), id: "C".repeat(64) };
    expect(
      await turnContextFor(
        {
          type: "mention",
          event: {
            ...upper,
            tags: [
              ["h", CHANNEL],
              ["e", ROOT.toUpperCase(), "", "root"],
              ["e", "F".repeat(64), "", "reply"],
            ],
          },
        },
        { flat: NOT_FLAT },
      ),
    ).toEqual({
      channel_id: CHANNEL,
      message_id: "c".repeat(64),
      thread_id: ROOT,
      trigger: "mention",
    });
    expect(
      await turnContextFor({ type: "watch", event: upper } as Trigger, {
        wake: { ...wake, root: ROOT.toUpperCase() },
        flat: NOT_FLAT,
      }),
    ).toEqual({
      channel_id: CHANNEL,
      message_id: "c".repeat(64),
      thread_id: ROOT,
      trigger: "watch",
    });
    expect(
      await turnContextFor(
        { ...wake, root: ROOT.toUpperCase() },
        { flat: NOT_FLAT },
      ),
    ).toEqual({
      channel_id: CHANNEL,
      message_id: null,
      thread_id: ROOT,
      trigger: "attention",
      author: "software",
    });
  });

  it("roots a top-level mention's thread at itself, and a flat DM has none", async () => {
    const top = await turnContextFor(
      { type: "mention", event: event() },
      { flat: NOT_FLAT },
    );
    expect(top.thread_id).toBe("c".repeat(64));
    const dm = await turnContextFor(
      { type: "mention", event: event() },
      { flat: (id) => id === CHANNEL },
    );
    expect(dm).toEqual({
      channel_id: CHANNEL,
      message_id: "c".repeat(64),
      thread_id: null,
      trigger: "mention",
    });
  });

  it("names the thread a plugin placed the mention in, keeping its signed message", async () => {
    const mention = { type: "mention", event: event() } as const;
    expect(
      await turnContextFor(mention, {
        flat: NOT_FLAT,
        placement: { root: ROOT },
      }),
    ).toEqual({
      channel_id: CHANNEL,
      message_id: "c".repeat(64),
      thread_id: ROOT,
      trigger: "mention",
    });
    expect(
      (
        await turnContextFor(mention, {
          flat: NOT_FLAT,
          placement: { topLevel: true },
        })
      ).thread_id,
    ).toBeNull();
  });

  it("gives a turn in a flat channel no thread, whatever root it names", async () => {
    const flat = (id: string) => id === CHANNEL;
    expect((await turnContextFor(wake, { flat })).thread_id).toBeNull();
    expect(
      (
        await turnContextFor(
          { type: "mention", event: event([["e", ROOT, "", "root"]]) },
          { flat },
        )
      ).thread_id,
    ).toBeNull();
  });

  it("uses the live route's channel, and null for one that isn't a UUID", async () => {
    const other = "44444444-4444-4444-8444-444444444444";
    const mention = { type: "mention", event: event() } as const;
    expect(
      (await turnContextFor(mention, { channelId: other, flat: NOT_FLAT }))
        .channel_id,
    ).toBe(other);
    expect(
      (await turnContextFor(mention, { channelId: "general", flat: NOT_FLAT }))
        .channel_id,
    ).toBeNull();
  });

  it("gives wakes without a signed event no message: attention, handoff and plugin", async () => {
    expect(await turnContextFor(wake, { flat: NOT_FLAT })).toEqual({
      channel_id: CHANNEL,
      message_id: null,
      thread_id: ROOT,
      trigger: "attention",
      author: "software",
    });
    const handoff = { ...wake, type: "plugin", from: {} } as unknown as Trigger;
    expect(await turnContextFor(handoff, { flat: NOT_FLAT })).toMatchObject({
      message_id: null,
      trigger: "plugin",
      author: "software",
    });
    const plugin = {
      ...wake,
      type: "plugin",
      plugin: "p",
      root: undefined,
    } as unknown as Trigger;
    expect(await turnContextFor(plugin, { flat: NOT_FLAT })).toEqual({
      channel_id: CHANNEL,
      message_id: null,
      thread_id: null,
      trigger: "plugin",
      author: "software",
    });
  });

  it("gives a watched event's turn that event as its message", async () => {
    const turn = await turnContextFor(
      { type: "watch", event: event(), slug: "watch/w" } as unknown as Trigger,
      { wake, flat: NOT_FLAT },
    );
    // Same message as a mention of that event: the trigger tells them apart.
    expect(turn).toEqual({
      channel_id: CHANNEL,
      message_id: "c".repeat(64),
      thread_id: ROOT,
      trigger: "watch",
    });
  });

  it("gives a watch over every channel its event's channel", async () => {
    const turn = await turnContextFor(
      {
        type: "watch",
        event: event(),
        slug: "watch/all",
      } as unknown as Trigger,
      { flat: NOT_FLAT },
    );
    expect(turn).toEqual({
      channel_id: CHANNEL,
      message_id: "c".repeat(64),
      thread_id: null,
      trigger: "watch",
    });
  });

  it("never names a selected event as the message of a timer, catch-up or source turn", async () => {
    const catchUp = {
      type: "catch-up",
      slug: "watch/w",
      events: [{ event: event() }],
    } as unknown as Trigger;
    const source = { type: "source", text: "" } as unknown as Trigger;
    for (const trigger of [timer, catchUp, source])
      expect(await turnContextFor(trigger, { wake, flat: NOT_FLAT })).toEqual({
        channel_id: CHANNEL,
        message_id: null,
        thread_id: ROOT,
        trigger: trigger.type,
        ...(trigger.type === "catch-up" ? {} : { author: "software" }),
      });
  });

  it("gives a standalone turn no channel, message or thread", async () => {
    expect(await turnContextFor(timer, { flat: NOT_FLAT })).toEqual({
      channel_id: null,
      message_id: null,
      thread_id: null,
      trigger: "timer",
      author: "software",
    });
  });

  it("says a person wrote only the owner's own mention, and software only what a verified agent signed", async () => {
    const mine = { ...event(), pubkey: OWNER };
    const author = async (trigger: Trigger) =>
      (await turnContextFor(trigger, { flat: NOT_FLAT })).author;
    expect(await author({ type: "mention", event: mine })).toBe("person");
    // Someone else's mention may be a person or a script; a watch hears what
    // nobody addressed to the agent, even its owner's message.
    expect(await author({ type: "mention", event: event() })).toBeUndefined();
    expect(
      await author({ type: "watch", event: mine, slug: "watch/w" } as Trigger),
    ).toBeUndefined();
    // An agent's message: its `auth` tag verifies (the NIP-OA test vector).
    const agent = {
      ...event([["auth", NIP_OA.owner, NIP_OA.conditions, NIP_OA.sig]]),
      ...NIP_OA.event,
    };
    expect(await author({ type: "mention", event: agent })).toBe("software");
    expect(
      await author({ type: "watch", event: agent, slug: "watch/w" } as Trigger),
    ).toBe("software");
  });

  it("leaves the author unsaid for a message that only claims to be software", async () => {
    const author = async (trigger: Trigger) =>
      (await turnContextFor(trigger, { flat: NOT_FLAT })).author;
    // Anyone can add these tags; a watch takes messages that passed no
    // authority check, so neither tag alone says software wrote it.
    const forged = event([["auth", OWNER, "", "f".repeat(128)]]);
    const tampered = {
      ...event([
        [
          "auth",
          NIP_OA.owner,
          NIP_OA.conditions,
          `${NIP_OA.sig.slice(0, -1)}8`,
        ],
      ]),
      ...NIP_OA.event,
    };
    const workflow = event([["buzz:workflow", "true"]]);
    for (const tagged of [forged, tampered, workflow]) {
      expect(await author({ type: "mention", event: tagged })).toBeUndefined();
      expect(
        await author({
          type: "watch",
          event: tagged,
          slug: "watch/w",
        } as Trigger),
      ).toBeUndefined();
    }
  });

  it("rejects rather than describe a delivery inexactly", async () => {
    await expect(
      turnContextFor(
        { type: "mention", event: { ...event(), id: "not-hex" } },
        { flat: NOT_FLAT },
      ),
    ).rejects.toThrow("Gateway context unavailable");
  });
});

describe("turnContext", () => {
  it("reads the context the runner froze, or nothing when external", () => {
    expect(turnContext({})).toBeUndefined();
    const turn = { message_id: null } as never;
    expect(
      turnContext({
        gateway: {
          route: {} as never,
          turn,
          upstream: { base: "/upstream/pi" },
        },
      }),
    ).toBe(turn);
  });
});
