import type { RelaySession } from "../relay/session";
import type { Agents } from "./service";
import type { RequestWork } from "./request-work";
import type { LocalWork } from "./local-activity";
import { localWorkMatchesThread, localWorkRoot } from "./local-activity";
import { activityTranscript } from "./activity-transcript";
import type { TypingEntry } from "../relay/typing";

export type WorkStopAgents = Pick<Agents, "interruptible" | "interrupt"> &
  Partial<Pick<Agents, "snapshot">>;
export type WorkStop = {
  key: string;
  lifecycle: boolean;
  interrupt: () => Promise<boolean> | Promise<void>;
};
type Scope = {
  channelId: string;
  messageId: string;
  /** null: the turn is confirmed to run at the channel's top level, which
   * only a DM's agent elsewhere can be stopped at. */
  threadRootId?: string | null | undefined;
};
type Activity = RelaySession["agentActivity"];

/** Capability and exact scope are shared by request and conversation popovers. */
export function workStop(
  work: Pick<
    RequestWork,
    "agent" | "lifecycle" | "stoppable" | "state" | "working"
  >,
  scope: Scope,
  activity: Activity | undefined,
  agents: WorkStopAgents | undefined,
): WorkStop | undefined {
  const key = JSON.stringify([work.agent, scope.channelId, scope.messageId]);
  if (work.lifecycle) {
    if (
      !activity ||
      !work.stoppable ||
      (work.state !== "working" && work.state !== "waiting")
    )
      return;
    return {
      key,
      lifecycle: true,
      interrupt: () =>
        activity.interrupt(work.agent, scope.channelId, scope.messageId),
    };
  }
  const root =
    scope.threadRootId === null
      ? null
      : (scope.threadRootId ?? scope.messageId);
  if (
    root === "" ||
    !work.working ||
    !agents ||
    !(root === null
      ? agents.interruptible(work.agent, activity, scope.channelId)
      : agents.interruptible(work.agent, activity))
  )
    return;
  return {
    key,
    lifecycle: false,
    interrupt: () =>
      agents.interrupt(
        work.agent,
        { channelId: scope.channelId, threadRootId: root },
        activity,
      ),
  };
}

/** The root a request's Stop names: null when its agent elsewhere runs the
 * live turn at the channel's top level, so only a DM offers Stop there. */
export function requestStopRoot(
  work: Pick<RequestWork, "agent" | "lifecycle" | "turns">,
  records: Parameters<typeof activityTranscript>[0],
  channelId: string,
  root: string,
): string | null {
  if (work.lifecycle) return root;
  const live = work.turns.filter(
    (turn) => turn.state === "working" && !turn.threadRootId,
  );
  if (!live.length) return root;
  const { turns } = activityTranscript(records, {
    agent: work.agent,
    channelId,
  });
  return live.some((turn) =>
    turns.some(
      (raw) => raw.turnId === turn.turnId && raw.threadRootId === null,
    ),
  )
    ? null
    : root;
}

export function conversationWorkStops(
  snapshot: ReturnType<Activity["snapshot"]> | undefined,
  agent: string,
  channelId: string,
  threadRootId: string | undefined,
  activity: Activity | undefined,
  agents: WorkStopAgents | undefined,
  /** Who is typing now; an agent the owner runs on another device can be
   * stopped where it types, even when its telemetry doesn't reach here. */
  typing: readonly TypingEntry[] = [],
): {
  control: WorkStop;
  work?: LocalWork;
  threadRootId?: string | undefined;
}[] {
  if (!snapshot) return [];
  const local = (snapshot.local ?? []).filter(
    (work) =>
      work.agent === agent &&
      work.channelId === channelId &&
      (!threadRootId || localWorkMatchesThread(work, threadRootId)),
  );
  const result = local.flatMap((work) => {
    const control = workStop(
      { ...work, lifecycle: true, working: work.state === "working" },
      work,
      activity,
      agents,
    );
    return control
      ? [{ control, work, threadRootId: localWorkRoot(work) }]
      : [];
  });
  // Local lifecycle evidence owns this agent's state, including settled work.
  if (local.length) return result;
  const turns =
    snapshot.status === "listening"
      ? activityTranscript(snapshot.records, { agent, channelId }).turns
      : [];
  // A turn confirmed at the channel's top level (null) may stop there, as in
  // a DM; one of unknown scope names nowhere to stop.
  const roots = new Set(
    turns.flatMap((turn) =>
      !turn.endedAt &&
      (typeof turn.threadRootId === "string"
        ? !threadRootId || turn.threadRootId === threadRootId
        : turn.threadRootId === null && !threadRootId) &&
      snapshot.turns.some(
        (live) =>
          live.agent === agent &&
          live.channelId === channelId &&
          live.turnId === turn.turnId &&
          live.state === "working",
      )
        ? [turn.threadRootId as string | null]
        : [],
    ),
  );
  // An owner's agent on another device: the thread it types in is one it
  // works in, even when its telemetry doesn't reach here. Typing outside a
  // thread names no thread to stop. Hosted agents stop by their telemetry.
  const elsewhere = agents
    ?.snapshot?.()
    ?.agents.some(
      (entry) => entry.pubkey === agent && entry.place === "elsewhere",
    );
  if (elsewhere)
    for (const entry of typing)
      if (
        entry.pubkey === agent &&
        entry.channelId === channelId &&
        entry.threadRootId &&
        (!threadRootId || entry.threadRootId === threadRootId)
      )
        roots.add(entry.threadRootId);
  return [...roots].flatMap((root) => {
    const control = workStop(
      { agent, lifecycle: false, working: true, state: "working" },
      { channelId, messageId: root ?? "", threadRootId: root },
      activity,
      agents,
    );
    return control ? [{ control, threadRootId: root ?? undefined }] : [];
  });
}
