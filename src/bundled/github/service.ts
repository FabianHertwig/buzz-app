// What the GitHub plugin offers other plugins: the pull request states the
// app holds, as the agent tool `github_pr_state` gives them. `prState` and
// `subscribe` never read GitHub, so a plugin can use what links, the panel and
// agents' watches have read without spending GitHub's limit. `watch` keeps a
// pull request read while a plugin shows it, as a link in a message does.
import { createManualChecks, type ManualChecks } from "./manual-checks";
import { type PullStateReport, pullStateReport } from "./pull-state-report";
import type { PullStates } from "./pull-states";
import { parseGitHubReference } from "./references";

export type { PullStateDetails, PullStateReport } from "./pull-state-report";

/** The pull request states the app holds. */
export type GitHubPulls = Readonly<{
  /** What `github_pr_state` answers for the pull request `url` names, from
   * what the app last read and without reading again: the same fields, with
   * `details` when `details` is true and something read them. Undefined when
   * the app holds no state for it (never read, could not be read, forgotten
   * after nobody showed it for a while) or `url` is not a pull request's (or
   * one of its pages, such as its files), where the tool would read GitHub
   * or fail. A merged pull request stays merged. */
  prState(
    url: string,
    options?: Readonly<{ details?: boolean }>,
  ): PullStateReport | undefined;
  /** Calls `listener` after a read records a changed state, or when reading
   * it again starts failing, fails for another reason, or works again (so
   * `last_read_failed` changed); read `prState` again then. An issue link's
   * read calls it too, though `prState` gives nothing for an issue. A read that
   * finds the same state only moves `read_at` and `age_seconds`, and is not
   * announced; nor is a state the app forgets. It does not make the app read
   * anything. */
  subscribe(listener: () => void): () => void;
  /** Keeps the pull request `url` names read while held, as a link shown in
   * a message does: read at once when the app holds no state for it, then as
   * often as links are (not while the window is hidden, nor once merged), and
   * kept while held. Watchers of one pull request share its reads, and pull
   * requests due together are read in batches. Calls `listener` when a read
   * changes its state; read `prState` then. Returns the release: call it once
   * the pull request is no longer shown; every watch ends when the GitHub
   * plugin stops. A `url` that is not a pull request's watches nothing. */
  watch(url: string, listener: () => void): () => void;
  /** Names checks that stay pending until a person acts, such as an approval
   * gate, each by its check run's `name` or commit status's `context`, without
   * the workflow GitHub's pages can put in front. While only those are
   * pending, an agent's watch of a pull request takes CI as finished and says
   * what it still waits on; it does not take the pull request as ready to
   * merge. It changes no other state here, and approves nothing. Several
   * plugins can add names, the same one too. Returns the release: call it when
   * your plugin stops. */
  addManualChecks(names: readonly string[]): () => void;
}>;

/** `ended` is given the call that ends every watch plugins hold, for when
 * the GitHub plugin stops: its store's reads are no longer anyone's to keep. */
export function gitHubPulls(
  states: PullStates,
  ended?: (end: () => void) => void,
  manual: ManualChecks = createManualChecks(),
): GitHubPulls {
  const held = new Set<() => void>();
  let over = false;
  ended?.(() => {
    over = true;
    for (const release of [...held]) release();
  });
  return Object.freeze({
    prState(url: string, options?: Readonly<{ details?: boolean }>) {
      // As a link names it: a pull request's files or commits page is the
      // pull request.
      const pull = parseGitHubReference(url, { pullSubtargets: true });
      if (pull?.kind !== "pull") return undefined;
      const state = states.get(pull.url);
      const read = states.readAt(pull.url);
      return typeof state === "object" && read
        ? pullStateReport({ state, ...read }, options?.details === true)
        : undefined;
    },
    subscribe: (listener: () => void) => states.observe(listener),
    watch(url: string, listener: () => void) {
      const pull = parseGitHubReference(url, { pullSubtargets: true });
      if (over || pull?.kind !== "pull") return () => {};
      const unwatch = states.watch(pull.url, listener);
      // Each release ends its own watch, once: called again, it must not end
      // a newer watch of the same pull request.
      const release = () => {
        if (held.delete(release)) unwatch();
      };
      held.add(release);
      return release;
    },
    addManualChecks: (names: readonly string[]) => manual.add(names),
  });
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    githubPulls: GitHubPulls;
  }
}
