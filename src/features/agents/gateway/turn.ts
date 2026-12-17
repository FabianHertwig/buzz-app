import { threadReference } from "../../relay/thread-reference";
import type { MentionPlacement } from "../mention-placement";
import { attestedOwner } from "../owner-attestation";
import type { ConversationWake, Delivery, Trigger } from "../service";
import {
  isBuzzUuid,
  turnErrors,
  type TurnAuthor,
  type TurnContext,
} from "./contract";

/** Where a turn is delivered, as the runner knows it at dispatch. */
export type TurnPlace = Readonly<{
  /** The agent's owner's hex pubkey. */
  owner: string;
  /** The live route's channel for an addressed trigger. */
  channelId?: string | undefined;
  /** The conversation a watch, timer or source wakes; absent for a
   * standalone turn, which has no channel or thread. */
  wake?: ConversationWake | undefined;
  /** Whether the delivery channel is flat (a DM of any size or a Solo
   * chat), so the turn has no thread. */
  flat: (channelId: string) => boolean;
  /** Where a plugin placed a mention (`Delivery.placement`). */
  placement?: MentionPlacement | undefined;
}>;

/** Where this turn happened, the signed event that caused it and what
 * started it, frozen at dispatch under the Buzz context contract. A mention,
 * or a signed event a watch delivered, is the turn's message; a wake, timer,
 * catch-up or source has no single signed event, so its message is null,
 * never a fabricated or selected one. The trigger's type tells a watch from
 * a mention, which share a message. The author is set only where Buzz knows
 * it ({@link authorOf}). Rejects when the delivery cannot be described
 * exactly. */
export async function turnContextFor(
  trigger: Trigger,
  place: TurnPlace,
): Promise<TurnContext> {
  const author = await authorOf(trigger, place.owner);
  const context = {
    ...describe(trigger, place),
    trigger: trigger.type,
    ...(author ? { author } : {}),
  };
  const invalid = turnErrors(context);
  if (invalid) throw new Error(`Gateway context unavailable: ${invalid}`);
  return Object.freeze(context);
}

/** The turn context the runner froze for this delivery; absent when the
 * agent's membership doesn't route through the gateway. */
export const turnContext = (delivery: Pick<Delivery, "gateway">) =>
  delivery.gateway?.turn;

function describe(
  trigger: Trigger,
  { channelId, wake, flat, placement }: TurnPlace,
): TurnContext {
  const uuid = (value: string | undefined) =>
    value !== undefined && isBuzzUuid(value) ? value : null;
  // Event IDs are hex, compared case-insensitively where they're read (a
  // thread's `e` tag may be uppercase), so the context carries the
  // contract's lowercase form.
  const where = (channel: string | undefined, root: string | undefined) => ({
    channel_id: uuid(channel),
    thread_id:
      root === undefined || (channel !== undefined && flat(channel))
        ? null
        : root.toLowerCase(),
  });
  switch (trigger.type) {
    case "mention": {
      const { event } = trigger;
      const root =
        placement && "topLevel" in placement
          ? undefined
          : (placement?.root ?? threadReference(event)?.rootId ?? event.id);
      return {
        ...where(channelId ?? channelOf(event), root),
        message_id: event.id.toLowerCase(),
      };
    }
    case "plugin":
    case "attention":
      return { ...where(trigger.channel, trigger.root), message_id: null };
    case "watch":
      // A watch over every channel has no wake, so its channel is the event's.
      return {
        ...where(
          wake?.channel ?? channelId ?? channelOf(trigger.event),
          wake?.root,
        ),
        message_id: trigger.event.id.toLowerCase(),
      };
    case "catch-up":
    case "source":
    case "timer":
      return { ...where(wake?.channel, wake?.root), message_id: null };
  }
}

/** Who wrote what started the turn, where Buzz knows it. A timer, source,
 * plugin or attention turn has no signed event, so software started it, as
 * it did a turn whose event an agent signed: one whose `auth` tag verifies
 * (`attestedOwner`), not one that merely carries the tag, since a watch
 * hears messages that passed no authority check. A mention the owner signed
 * is a person's. Anything else is left unsaid, never guessed: another key's
 * mention may be a person or a script, a watch hears a message nobody
 * addressed to the agent, a catch-up gathers several, and a relay
 * workflow's marker is verifiable only against the community's workflow
 * key, which the runner does not hold. */
async function authorOf(
  trigger: Trigger,
  owner: string,
): Promise<TurnAuthor | undefined> {
  switch (trigger.type) {
    case "timer":
    case "source":
    case "plugin":
    case "attention":
      return "software";
    case "catch-up":
      return undefined;
    case "mention":
    case "watch": {
      const { event } = trigger;
      if (await attestedOwner(event)) return "software";
      const ownMention = trigger.type === "mention" && event.pubkey === owner;
      return ownMention ? "person" : undefined;
    }
  }
}

type Tagged = { tags: readonly (readonly string[])[] };

const channelOf = (event: Tagged) =>
  event.tags.find(([name]) => name === "h")?.[1];
