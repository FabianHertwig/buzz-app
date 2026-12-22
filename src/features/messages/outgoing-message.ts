import type { Contribution } from "../../plugins/contributions";
import type {
  ContributionReader,
  OutgoingTitlePolicy,
  SendGate,
} from "../conversation/contracts";
import { isHuddleRoom } from "../huddle/lifecycle";
import type { UploadedAttachment } from "../relay/attachments";
import type { MentionPicks } from "../relay/messages";
import type { RelaySession } from "../relay/session";
import { composerToken, foreignToken } from "./composer-token";
import { signMessageTokens } from "./message-tokens";
import { isTeamMention } from "../relay/team-mentions";

/** A message the composer is about to publish, after its prompts and uploads.
 * Plain JSON, so a send gate can save it and hand it to `publish` later.
 * Gates get a deeply frozen copy, so one gate cannot change what another
 * holds. `attachments`, `picks`, `tokens` and `teams` are host data to keep unchanged. */
export type OutgoingMessage = Readonly<{
  channelId: string;
  /** A thread reply's root, and the reply it answers when not the root. */
  threadRootId?: string;
  /** Preserve a title request when a send gate holds this post. */
  threadTitle?: true;
  parentId?: string;
  /** Also show this direct reply in its channel. */
  broadcast?: true;
  text: string;
  /** Who it notifies; people sent as references are in `references`. */
  recipients: readonly string[];
  references: readonly string[];
  attachments: readonly UploadedAttachment[];
  picks: MentionPicks;
  mediaTarget?: string;
  tokens?: readonly unknown[];
  teams?: readonly unknown[];
}>;

const freeze = <T extends object>(item: T) => {
  for (const nested of Object.values(item))
    if (nested && typeof nested === "object") freeze(nested);
  return Object.freeze(item);
};

function titleChannel(session: RelaySession, channelId: string) {
  const channel = session.channels
    .list()
    .channels.find((item) => item.id === channelId);
  return (
    (channel?.channelType === "stream" || channel?.channelType === "forum") &&
    !channel.huddle &&
    !isHuddleRoom(channel.description)
  );
}

/** Resolve once for the whole send, before the composer accepts the draft. */
export function requestOutgoingTitle(
  policies: ContributionReader<OutgoingTitlePolicy> | undefined,
  session: RelaySession,
  channelId: string,
  recipients: readonly string[],
  attempt: AbortSignal,
): false | Promise<boolean> {
  const entries = policies?.snapshot();
  const { viewer, scope } = session;
  if (
    !entries?.length ||
    !viewer ||
    attempt.aborted ||
    !titleChannel(session, channelId)
  )
    return false;

  const controller = new AbortController();
  const context = Object.freeze({
    channelId,
    viewer,
    scope,
    recipients: Object.freeze([...new Set(recipients)]),
    signal: controller.signal,
  });
  return new Promise<boolean>((resolve) => {
    const stop = () => finish(false);
    const budget = 1500;
    const deadline = performance.now() + budget;
    const timer = setTimeout(stop, budget);
    attempt.addEventListener("abort", stop, { once: true });
    function finish(title: boolean) {
      clearTimeout(timer);
      attempt.removeEventListener("abort", stop);
      resolve(title);
      controller.abort();
    }
    let remaining = entries.length;
    async function ask(entry: Contribution<OutgoingTitlePolicy>) {
      try {
        const answer = await entry.requestTitle(context);
        if (controller.signal.aborted) return;
        // A promise can settle before an overdue timer gets a turn.
        if (performance.now() >= deadline) return stop();
        if (
          answer === true &&
          policies?.snapshot().includes(entry) &&
          titleChannel(session, channelId)
        )
          return finish(true);
      } catch {
        // A failed policy cannot prevent another policy or the send.
      }
      if (--remaining === 0) stop();
    }
    const ordered = [...entries].sort((a, b) =>
      a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
    );
    for (const entry of ordered) {
      if (performance.now() >= deadline) return stop();
      void ask(entry);
    }
  });
}

/** The first gate answer other than false: true when a gate keeps the
 * message, `{ refuse }` when one refuses it. Gates are asked by contribution
 * key; a throwing gate, or a refusal without a reason, is skipped, so the host
 * publishes as before. */
export function heldBySendGate(
  gates: ContributionReader<SendGate> | undefined,
  message: OutgoingMessage,
  session: RelaySession,
) {
  const entries = [...(gates?.snapshot() ?? [])].sort((a, b) =>
    a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
  );
  if (!entries.length) return false;
  const frozen = freeze(structuredClone(message));
  for (const gate of entries) {
    try {
      const answer = gate.hold(frozen, session);
      if (answer === true) return true;
      if (
        typeof answer === "object" &&
        typeof answer?.refuse === "string" &&
        answer.refuse.trim()
      )
        return { refuse: answer.refuse };
    } catch (error) {
      console.warn(`Send gate ${gate.key} failed`, error);
    }
  }
  return false;
}

/** Publishes a held message as the event the composer would have sent, chips
 * included, without repeating the composer's checks. */
export async function publishOutgoing(
  session: RelaySession,
  message: OutgoingMessage,
) {
  // A message held by a newer build may carry chips this one doesn't know.
  const tokens = (message.tokens ?? [])
    .filter((token) => !foreignToken(token))
    .map((token) => {
      const valid = composerToken(token);
      if (!valid) throw new Error("This message has an invalid chip.");
      return valid;
    });
  const teams = (message.teams ?? []).map((team) => {
    if (!isTeamMention(team))
      throw new Error("This message has an invalid team.");
    return team;
  });
  const publish = () =>
    message.threadRootId
      ? session.messages.reply(
          message.channelId,
          message.threadRootId,
          message.text,
          message.recipients,
          message.attachments,
          message.parentId,
          message.references,
          message.picks,
          message.mediaTarget,
          message.broadcast,
        )
      : session.messages.send(
          message.channelId,
          message.text,
          message.recipients,
          message.attachments,
          undefined,
          message.references,
          message.picks,
          ...(message.threadTitle === true &&
          titleChannel(session, message.channelId)
            ? [true]
            : []),
        );
  return tokens.length || teams.length
    ? signMessageTokens(tokens, publish, teams)
    : publish();
}
