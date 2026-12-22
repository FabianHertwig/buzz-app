/** One visit's Join requests, owned by the channel lifecycle and not by the
 * views that show them.
 *
 * A join is published for the channel, not for the notice that asked: it
 * stays alive while any notice for the channel is watching, so closing the
 * thread that clicked Join cannot cancel what the preview still shows. It is
 * cancelled when the last notice goes (nobody is left to see it), and with the
 * session. The outcome, its error and a request waiting for the channel's
 * membership authority (NIP-MA) are all kept here, so every open notice
 * renders the same thing and none keeps a copy. */
export type JoinState = Readonly<{
  /** `requested`: stored for the channel's authority to decide. */
  status: "idle" | "pending" | "requested" | "failed";
  /** Why a join failed; unset for the generic refusal. */
  error?: string;
  /** The join may have taken effect anyway: trying again checks. */
  unconfirmed?: true;
}>;

/** No join: the one answer for a channel the visit has not joined. */
export const idleJoin: JoinState = Object.freeze({ status: "idle" });

export function createJoinRequests({
  run,
  unconfirmed,
  listed,
  notify,
}: {
  run(
    channelId: string,
    signal: AbortSignal,
    /** Whether the run is still the channel's live join, checked right
     * before it publishes. */
    active: () => boolean,
    // biome-ignore lint/suspicious/noConfusingVoidType: As the lifecycle's run: a finished command returns nothing.
  ): Promise<void | "requested">;
  unconfirmed(reason: unknown): boolean;
  /** Whether discovery now lists the viewer on the channel. Tell the owner
   * when that may have changed with `discovered`. */
  listed(channelId: string): boolean;
  notify(): void;
}) {
  const states = new Map<string, JoinState>();
  const runs = new Map<string, AbortController>();
  // Runs discovery saw approval during. Their outcome is never stored, at
  // whatever membership it arrives: the answer to that request is moot.
  const superseded = new WeakSet<AbortController>();
  // When each run is over, so a join that replaces a superseded one can wait
  // for it: the lifecycle runs one command at a time.
  const finished = new WeakMap<AbortController, Promise<unknown>>();
  // How many join notices show each channel now.
  const watchers = new Map<string, number>();
  const set = (id: string, state: JoinState | undefined) => {
    if (state) states.set(id, state);
    else if (!states.delete(id)) return;
    notify();
  };
  const abort = (id: string) => {
    runs.get(id)?.abort();
    runs.delete(id);
  };
  return {
    state: (id: string): JoinState => states.get(id) ?? idleJoin,
    /** Discovery changed. A channel that now lists the viewer is joined:
     * whatever this visit stored for it (a request, a failure) is over, so no
     * later removal brings it back. A join still in flight keeps going, and
     * keeps blocking a second one, but it is superseded: its late outcome is
     * ignored, even if the viewer was removed again by the time it arrives. */
    discovered() {
      for (const id of [...states.keys(), ...runs.keys()]) {
        if (!listed(id)) continue;
        const running = runs.get(id);
        if (running) superseded.add(running);
        set(id, undefined);
      }
    },
    /** Starts the channel's join, unless one is in flight or waiting. Does
     * nothing with no notice watching: there is no one to show it to. A run
     * that discovery superseded does not block it: Join is never a dead
     * click. The new run starts once the old one is over, and the old one's
     * outcome stays ignored. */
    join(id: string) {
      const status = states.get(id)?.status;
      const previous = runs.get(id);
      if (
        !watchers.has(id) ||
        (previous && !superseded.has(previous)) ||
        status === "pending" ||
        status === "requested"
      )
        return;
      previous?.abort();
      const controller = new AbortController();
      runs.set(id, controller);
      set(id, { status: "pending" });
      const settle = (state: JoinState | undefined) => {
        if (runs.get(id) !== controller) return;
        runs.delete(id);
        if (!superseded.has(controller)) set(id, state);
      };
      // Whether this run is still the channel's join: approval, an unwatch
      // or a newer join ends it. A run that is no longer live never starts
      // and never publishes; one already published has its outcome ignored.
      const live = () =>
        runs.get(id) === controller &&
        !controller.signal.aborted &&
        !superseded.has(controller);
      const after = previous ? finished.get(previous) : undefined;
      // With nothing to wait for, the run starts at once.
      const attempt = after
        ? after.then(() =>
            live() ? run(id, controller.signal, live) : undefined,
          )
        : run(id, controller.signal, live);
      finished.set(
        controller,
        attempt.then(
          () => {},
          () => {},
        ),
      );
      attempt.then(
        (outcome) =>
          settle(outcome === "requested" ? { status: "requested" } : undefined),
        (reason: unknown) =>
          settle(
            unconfirmed(reason)
              ? { status: "failed", unconfirmed: true }
              : {
                  status: "failed",
                  ...(reason instanceof Error ? { error: reason.message } : {}),
                },
          ),
      );
    },
    /** A notice for `id` is showing, until the returned function is called.
     * The last one to go ends the join, so coming back offers Join again. */
    watch(id: string) {
      watchers.set(id, (watchers.get(id) ?? 0) + 1);
      let watching = true;
      return () => {
        if (!watching) return;
        watching = false;
        const left = (watchers.get(id) ?? 1) - 1;
        if (left > 0) return void watchers.set(id, left);
        watchers.delete(id);
        abort(id);
        set(id, undefined);
      };
    },
    /** The channel's membership settled some other way. */
    forget(id: string) {
      abort(id);
      set(id, undefined);
    },
    /** A new visit: nothing carries over or runs on. Notices still showing
     * keep watching. */
    clear() {
      for (const controller of runs.values()) controller.abort();
      runs.clear();
      if (states.size === 0) return;
      states.clear();
      notify();
    },
    /** The session is ending. */
    dispose() {
      this.clear();
      watchers.clear();
    },
  };
}
