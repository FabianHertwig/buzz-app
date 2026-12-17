// Auto-fix of a GitHub pull request: the owner asks one of their agents to
// keep it green and handle its feedback. The host saves, as the owner, the
// Interest and the pull request watch the agent would make itself with
// interest_set and github_watch_pr, so every way in shares one watch per pull
// request and agent. The GitHub panel's switch and plugins call it through
// `ctx.agents.githubPrAutoFix`; each draws its own control.
import {
  interestPaused,
  interestSlug,
  sourceCompleted,
  watchSlug,
  type AttentionObject,
  type AttentionValue,
  type Interest,
  type SourceWatch,
} from "./attention";
import type { AgentKey } from "./membership";
import type {
  Agent,
  AgentChange,
  AgentsSnapshot,
  GithubPrAutoFix,
  GithubPrAutoFixAgents,
} from "./types";

/** The Attention source the GitHub plugin runs pull request watches with. */
export const GITHUB_PR_PROVIDER = "attention/github-pr";

/** A GitHub pull request URL as the GitHub provider keys it: lowercase
 * `https://github.com/owner/repo/pull/N`, or undefined for anything else. */
export function githubPullUrl(url: string) {
  const match =
    /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?:[/?#].*)?$/i.exec(
      url.trim(),
    );
  return match
    ? `https://github.com/${match[1]}/${match[2]}/pull/${match[3]}`.toLowerCase()
    : undefined;
}

/** The id github_watch_pr gives the watch of the pull request at `url`, a
 * URL `githubPullUrl` already made canonical. */
export async function githubPrWatchId(url: string) {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(url),
  );
  return `github-${Array.from(new Uint8Array(hash), (byte) =>
    byte.toString(16).padStart(2, "0"),
  )
    .join("")
    .slice(0, 40)}`;
}

/** The Interest auto-fix makes for the watch `watchId`. */
export const autoFixInterestId = (watchId: string) =>
  `autofix-${watchId.replace(/^github-/, "")}`;

export function autoFixInterest(url: string, label: string): Interest {
  return {
    type: "interest",
    title: `Auto-fix ${label}`,
    summary: "Fix failing checks and handle review feedback until it merges.",
    instructions: [
      `Keep ${url} green and handle its feedback until it merges. The owner turned this on from the pull request's Auto-fix switch.`,
      "",
      "- CI failed: read the failed jobs' logs with gh (gh pr checks, then gh run view --log-failed), reproduce locally where you can, fix the cause, and push one commit. Don't skip, disable or weaken a check to make it pass.",
      "- Review feedback: fix what is clear and actionable, then reply on its thread with a comment that starts with 🤖. Ask the owner in this conversation when feedback is ambiguous, conflicts with other feedback, or changes the scope.",
      "- Merge conflicts or behind its base: update the branch from its base. Never force-push unless the owner says so.",
      "- After three failed attempts at the same check, stop and tell the owner in this conversation what you tried.",
      "- Ready to merge: tell the owner. Don't merge it or turn on auto-merge unless they ask.",
      "- Merged or closed: say so in this conversation, then remove this watch with watch_remove and this Interest with interest_remove.",
      "",
      "Post a short note in this conversation after each push saying what you changed and why.",
    ].join("\n"),
  };
}

/** The agents that run on this device; only those run watches. */
export const runsHere = (agent: Agent) =>
  agent.place === "here" && !agent.deleting && !agent.unfinished;

/** The agent's live watch of the pull request, if it has one: one that is
 * off, whose Interest is paused or gone, whose run ended, or that the host
 * skipped as invalid or over a limit wakes nobody. */
export function activeWatch(agent: Agent, watchId: string) {
  const slug = watchSlug(watchId);
  if (agent.skipped?.[slug]) return undefined;
  const object = agent.attention[slug];
  const value = object?.value;
  if (value?.type !== "source" || !value.enabled) return undefined;
  if (
    agent.attention[interestSlug(value.interest_id)]?.value.type !== "interest"
  )
    return undefined;
  if (agent.skipped?.[interestSlug(value.interest_id)]) return undefined;
  if (interestPaused(agent.attention, value.interest_id)) return undefined;
  return sourceCompleted(agent.sourceRuns, object) ? undefined : object;
}

/** Whether `watch` is the one auto-fix makes for `channel`: for auto-fix's
 * Interest, waking at the conversation's top level. A watch the agent keeps
 * for another job may only report, so it isn't auto-fix. */
export function isAutoFix(
  watch: AttentionObject,
  watchId: string,
  channel: string,
) {
  const value = watch.value;
  return (
    value.type === "source" &&
    value.interest_id === autoFixInterestId(watchId) &&
    value.channel === channel &&
    !value.root
  );
}

/** Whether auto-fix's Interest for the pull request is there but paused. A
 * pause is the owner's to lift, so auto-fix doesn't turn on over it. */
export const autoFixPaused = (agent: Agent, watchId: string) =>
  interestPaused(agent.attention, autoFixInterestId(watchId));

/** The change that turns auto-fix on for `agent` in `channel`, replacing a
 * watch of the pull request that ended, was paused or was for another job.
 * Auto-fix's Interest is written only when it isn't there: one that stayed
 * because another watch or timer uses it, or that the owner edited, keeps
 * its instructions. Both objects are expected as read, or still empty, so an
 * edit or another enable meanwhile makes the save fail. */
export function enableAutoFix(
  agent: Agent,
  watchId: string,
  input: Readonly<{ url: string; label: string; channel: string }>,
): AgentChange {
  const interestId = autoFixInterestId(watchId);
  const watch: SourceWatch = {
    type: "source",
    interest_id: interestId,
    name: `Auto-fix ${input.label}`,
    enabled: true,
    provider: GITHUB_PR_PROVIDER,
    // A new revision starts the watch over, as github_watch_pr's does.
    config: { pr: input.url, revision: crypto.randomUUID() },
    channel: input.channel,
  };
  const interest = agent.attention[interestSlug(interestId)];
  return {
    attention: {
      ...(interest
        ? {}
        : {
            [interestSlug(interestId)]: autoFixInterest(input.url, input.label),
          }),
      [watchSlug(watchId)]: watch,
    },
    // The host compares each as JSON, so an absent one expects the slug empty.
    attentionExpected: {
      [interestSlug(interestId)]: interest,
      [watchSlug(watchId)]: agent.attention[watchSlug(watchId)],
    } as Record<string, AttentionObject>,
  };
}

/** The change that turns auto-fix off: the watch goes, and the Interest
 * auto-fix made goes with it once nothing else uses it, a skipped object
 * included. An Interest the agent made stays. */
export function disableAutoFix(agent: Agent, watchId: string): AgentChange {
  const slug = watchSlug(watchId);
  const current = agent.attention[slug];
  if (!current) return {};
  const ours = autoFixInterestId(watchId);
  const used = [
    ...Object.values(agent.attention),
    ...Object.values(agent.skipped ?? {}),
  ].some((object) => {
    const value = object.value as {
      type?: unknown;
      interest_id?: unknown;
    } | null;
    return (
      object.slug !== slug &&
      !!value &&
      value.type !== "interest" &&
      value.interest_id === ours
    );
  });
  const interest = agent.attention[interestSlug(ours)];
  const attention: Record<string, AttentionValue | null> = { [slug]: null };
  const attentionExpected: Record<string, AttentionObject> = {
    [slug]: current,
  };
  if (interest && !used) {
    attention[interestSlug(ours)] = null;
    attentionExpected[interestSlug(ours)] = interest;
  }
  return { attention, attentionExpected };
}

/** One of the owner's agents here, other than `except`, that already
 * auto-fixes the pull request in `channel`, member or not. */
export function autoFixingOther(
  agents: readonly Agent[],
  watchId: string,
  channel: string,
  except?: AgentKey,
) {
  return agents.filter(runsHere).find((agent) => {
    if (agent.key === except) return false;
    const watch = activeWatch(agent, watchId);
    return !!watch && isAutoFix(watch, watchId, channel);
  });
}

/** Which agent auto-fixes: one already auto-fixing it here, then one
 * watching it for another job, then the caller's remembered pick, then the
 * conversation's only agent. With none in the conversation, `bestie` is
 * offered, for the caller to add first. */
export function autoFixAgents(
  input: Readonly<{
    agents: readonly Agent[];
    members: readonly string[];
    watchId: string;
    channel: string;
    remembered?: AgentKey | undefined;
    bestie?: string | undefined;
  }>,
): GithubPrAutoFixAgents {
  const local = input.agents.filter(runsHere);
  const candidates = local.filter((agent) =>
    input.members.includes(agent.pubkey),
  );
  const fixesHere = (agent: Agent) => {
    const watch = activeWatch(agent, input.watchId);
    return !!watch && isAutoFix(watch, input.watchId, input.channel);
  };
  // Any agent here, member or not: one that left the conversation can still
  // be turned off, and turning it on refuses a second one either way.
  const active = candidates.find(fixesHere) ?? local.find(fixesHere);
  const other = active
    ? undefined
    : candidates.find((agent) => activeWatch(agent, input.watchId));
  const remembered = candidates.find((agent) => agent.key === input.remembered);
  const chosen =
    active ??
    other ??
    remembered ??
    (candidates.length === 1 ? candidates[0] : undefined);
  const bestie = candidates.length
    ? undefined
    : local.find((agent) => agent.pubkey === input.bestie);
  return { candidates, active, other, chosen, bestie };
}

type Host = Readonly<{
  snapshot(): Pick<AgentsSnapshot, "status" | "agents">;
  save(key: AgentKey, change: AgentChange): Promise<unknown>;
  attentionProviders(): readonly Readonly<{ provider: string }>[];
}>;

/** `ctx.agents.githubPrAutoFix` over the agents service `host`. */
export function createGithubPrAutoFix(host: Host): GithubPrAutoFix {
  /** Turn-ons in flight, by conversation and watch: one at a time, so two
   * views can't each turn it on for a different agent before either save
   * shows. */
  const activating = new Set<string>();
  const listed = () => {
    const now = host.snapshot();
    return now.status === "ready" ? now.agents : [];
  };
  const canonical = (url: string) => {
    const found = githubPullUrl(url);
    if (!found) throw new Error("Auto-fix needs a GitHub pull request URL.");
    return found;
  };
  /** `agent` as the agents service has it now, if auto-fix can start with
   * it: its Attention may have changed or still be loading. */
  const ready = (
    agent: Agent,
    watchId: string,
    channel: string,
    label: string,
  ) => {
    const agents = listed();
    const found = agents.find((each) => each.key === agent.key);
    if (!found || !runsHere(found))
      throw new Error(`${agent.name} isn’t available here anymore.`);
    // Another agent here still loading its Attention may already fix it, unseen.
    const loading = agents.find(
      (each) => runsHere(each) && each.attentionPending,
    );
    if (loading)
      throw new Error(
        `${loading.name}’s Attention is still loading. Try again in a moment.`,
      );
    if (!found.attentionEnabled)
      throw new Error(
        `Attention is off for ${found.name}, so it can’t wake to fix this.`,
      );
    if (autoFixPaused(found, watchId))
      throw new Error(
        `${found.name}’s auto-fix Interest for ${label} is paused. Resume it to turn auto-fix on.`,
      );
    const other = autoFixingOther(agents, watchId, channel, found.key);
    if (other)
      throw new Error(`${other.name} is already auto-fixing ${label}.`);
    return found;
  };
  return {
    available: () =>
      host
        .attentionProviders()
        .some((source) => source.provider === GITHUB_PR_PROVIDER),
    watchId: async (url) => githubPrWatchId(canonical(url)),
    agents: (input) => autoFixAgents({ ...input, agents: listed() }),
    paused: autoFixPaused,
    async enable(agent, input) {
      const url = canonical(input.url);
      const watchId = await githubPrWatchId(url);
      const reservation = `${input.channel} ${watchId}`;
      if (activating.has(reservation))
        throw new Error(
          `Auto-fix for ${input.label} is already turning on here. Wait for it to finish.`,
        );
      activating.add(reservation);
      try {
        const found = ready(agent, watchId, input.channel, input.label);
        // Expected as the caller saw it: a watch or Interest another session
        // made or edited since makes the save fail instead of being replaced.
        await host.save(
          found.key,
          enableAutoFix(agent, watchId, { ...input, url }),
        );
      } finally {
        activating.delete(reservation);
      }
    },
    async disable(agent, url) {
      const change = disableAutoFix(
        agent,
        await githubPrWatchId(canonical(url)),
      );
      if (change.attention) await host.save(agent.key, change);
    },
  };
}
