import { steerPrompt } from "../../../bundled/claude-code/prompt";
import { unsupportedSynced } from "../../agents/agent-config";
import type { HostMcpServer } from "../../host/service";
import { ContextMeter } from "../context-meter";
import { NO_OPTIONS, offers, optionState, values } from "./options";
import { type AcpProcess, REQUEST_TIMEOUT_MS } from "./process";
import { AUTH_REQUIRED, codeOf, errorMessage, stepLabel } from "./steps";
import {
  type ActivityReceipt,
  type BuildPrompt,
  type Choice,
  FRESH,
  type Mark,
  type OptionState,
  type Overridden,
  type Pick,
  type Settled,
  type Source,
} from "./types";

/** The most of a turn's text kept, to post when it answers nowhere in Buzz. */
const WRITTEN_LIMIT = 20_000;
/** How long a prompt the harness refused as `heldByOther` is sent again. */
export const HELD_RETRY_MS = 20_000;

type Waiter = (settled: Settled) => void;

/** A session's settings, as `session/new` and `session/set_config_option`
 * return them. */
export type ConfigOptions = {
  configOptions?: {
    category?: string | null;
    options?: ConfigValue[];
  }[];
};
/** A select's choice, or a group of them. */
export type ConfigValue = { value?: string; options?: ConfigValue[] };
/** A prompt the harness took in: it received every message in it. */
const SUCCESS = new Set(["end_turn", "max_tokens", "max_turn_requests"]);

/** The request signal still ends tool authority on successful completion. */
export const ACP_NORMAL_COMPLETION = "The ACP turn completed normally";

/** What a pinned session (one whose agent sets `pin`) does beyond the
 * client's plain path, given by its `AgentSessions`. */
export type Parity = Readonly<{
  /** Its agent's pinned snapshot, given to `build` and the Buzz tools. */
  pinned: unknown;
  /** Picks go through `session/set_config_option`. */
  configOptions: boolean;
  /** Before any option is set, so no saved record outlives what it says. */
  setting(): void;
  /** A built turn succeeded: the harness has every message through `covered`. */
  commit(covered: Mark): void;
  /** A resumed session failed before any prompt in it succeeded. */
  lost(): void;
  refuse?(state: OptionState, pick: Pick, source: Source): string | undefined;
  onState?(state: OptionState): void;
}>;

/** Chooses a turn's model and effort as it starts (`Delivery.route`);
 * undefined sends nothing. */
export type TurnRoute = () => Promise<
  Readonly<{ model?: string; effort?: string }> | undefined
>;
/** One turn's extra inputs: on a pinned session, and its model route. */
export type Turn = Readonly<{
  build?: BuildPrompt<never>;
  source?: Source;
  route?: TurnRoute;
}>;

/** One conversation's ACP session. Messages sent while a turn runs are
 * steered into it, when the harness can steer; one that arrives as the turn
 * ends, or asks for another model, runs as the next turn. */
export class AcpSession {
  /** The conversation it serves. */
  conversation: string | undefined;
  /** Takes the first name the harness generates for it; a titled session gets
   * none. */
  named: ((title: string) => void) | undefined;
  /** Opened for a caller that bounds its own wait, and no conversation's
   * yet: its close goes without the harness deadline, as one that ran late
   * would stop the process and every session in it. */
  untimed = false;
  /** Sees each update first, and whether a `session/prompt` is in flight.
   * A `session/load` replay never reaches it. One that throws is logged,
   * and the update is handled anyway. */
  observe:
    | ((update: Record<string, unknown>, prompting: boolean) => void)
    | undefined;
  /** Run before each new turn is sent, one at a time: brings the session's
   * system prompt up to date. `untimed` sends without the harness deadline,
   * for a caller that bounds the wait itself. */
  beforeTurn: ((untimed?: boolean) => Promise<void>) | undefined;
  /** Set by its `AgentSessions` when its agent pins sessions. */
  parity: Parity | undefined;
  /** The harness's latest option state, kept only for a pinned session. */
  state: OptionState = NO_OPTIONS;
  /** The latest title the harness gave it. */
  title: string | undefined;
  /** Between `session/load` and its answer: updates only set state. */
  replaying = false;
  /** Between `session/load` or `session/resume` and its answer: option
   * updates are kept, before its owner is attached. */
  reopening = false;
  /** Opened from a saved record rather than new. */
  resumed = false;
  /** The newest message the harness definitely received. */
  covered: Mark = FRESH;
  /** Which fields Buzz has set on it. */
  overridden: Overridden = { model: false, effort: false };
  /** A prompt in it has succeeded. */
  private succeeded = false;
  /** The harness's id for the running turn, which a steer must name. */
  private runId: string | undefined;
  /** Steers waiting for the running turn's id, which the harness sends just
   * after the turn starts. */
  private runWaiters: ((runId: string | undefined) => void)[] = [];
  /** A `session/prompt` is in flight. */
  private prompting = false;
  /** Confirms the in-flight prompt once the harness starts or answers it. */
  private confirmPrompt: (() => void) | undefined;
  private readonly steering = new Set<Waiter>();
  private steered = Promise.resolve();
  /** Turns to run, each with the model and level it was asked for, if any. */
  private readonly queue: ({
    text: string;
    model?: string;
    effort?: string;
    kept?: string;
    current?: () => boolean;
    refresh?: ActivityReceipt["refresh"];
    waiter?: Waiter;
    delivered?: () => void;
    accepted?: () => void;
  } & Turn)[] = [];
  /** The model the running turn runs on; empty is its provider's default. */
  private model = "";
  /** The thinking level the running turn runs on; empty is the harness's own. */
  private level = "";
  /** The thinking levels the harness last listed for the session's model. */
  private levels: readonly string[] = [];
  /** Messages sent and not yet answered. */
  private pending = 0;
  private waiters: Waiter[] = [];
  /** The waiter that posts the burst's error or text: the latest message
   * acknowledged, else the latest sent. */
  private owner: Waiter | undefined;
  private readonly active = new Map<string, ActivityReceipt>();
  private lastStep = "";
  private actionReceipt: ActivityReceipt | undefined;
  private readonly actions = new Set<string>();
  /** The receipt each queued request displaced in its scope, superseded only
   * once that request is sent, so a request refused before then gives the
   * scope back, Stop included. */
  private readonly displaced = new Map<
    Waiter,
    {
      scope: string;
      prior?: ActivityReceipt | undefined;
      activity: ActivityReceipt;
    }
  >();
  /** The burst's latest error, with the JSON-RPC code of that same error. */
  private lastFailure: { error: string; code?: number } | undefined;
  /** Whether this work answered in Buzz, and what the harness wrote meanwhile: a
   * provider failure comes back as text, and text is never posted. */
  private acted = false;
  private written = "";
  /** The session's context size, from the harness's `usage_update`. */
  private readonly context = new ContextMeter();
  private closed = false;
  /** A final message ended the work: the id of its tool call, whose result
   * cancels the running turn once the harness reports it, then `true` until
   * that turn ends. Meanwhile the turn takes no steers. */
  private ending: string | true | undefined;
  /** The work the owner stopped, while the harness ends it: the messages it
   * had taken, and their activity. What it wrote meanwhile is not posted, and
   * messages sent since wait for a turn of their own. `ended` is set once
   * the cancel ended the turn, not when the turn finished on its own. */
  private stopped:
    | { waiters: Waiter[]; receipts: Set<ActivityReceipt>; ended?: true }
    | undefined;
  private idlers: (() => void)[] = [];
  /** How often its work has been stopped or has ended. */
  private generation = 0;
  /** Cancellation belongs to this burst of work, never the next one. */
  private work: AbortController | undefined;
  /** An unknown or limited outcome keeps the whole burst cancellable. */
  private normalCompletion: boolean | undefined;

  constructor(
    private readonly acp: AcpProcess,
    readonly id: string,
    /** Serves this session's Buzz tools; closed with it. */
    readonly server?: HostMcpServer,
    private readonly choice?: () => Choice,
    /** The provider, model and thinking level it runs on, as chosen here. */
    public chosen: Choice = { provider: "", model: "" },
    /** Instructions that lead its first prompt, for a harness that takes no
     * system prompt. */
    public preamble = "",
  ) {}
  /** Says which of its MCP servers failed to start, after its prompt. */
  mcpNote = "";

  /** A retained voice session can run work initiated by the harness. */
  private externalRuns = false;
  private externalReserved = false;
  private externalIdlers: (() => void)[] = [];
  /** Goose reserves the whole live interaction, including gaps between runs. */
  reserveExternal() {
    if (!this.externalRuns || !this.quiet() || this.closed)
      throw new Error("The session is not idle for voice");
    this.externalReserved = true;
  }
  /** Teardown waits for delegated work, not text waiting behind the reservation. */
  externalIdle(): Promise<void> {
    if (this.closed || !this.externalRun) return Promise.resolve();
    return new Promise((resolve) => this.externalIdlers.push(resolve));
  }
  observeExternalRuns(enabled: boolean) {
    if (!enabled) {
      // A canceled opening can release its lease while pre-existing typed
      // work still runs. That work keeps its tool authority.
      if (this.externalReserved || this.externalRun) this.generation++;
      this.externalReserved = false;
    }
    this.externalRuns = enabled;
    this.wake();
    void this.pump();
  }
  private get externalRun() {
    return this.externalRuns && !!this.runId && !this.prompting;
  }
  get busy() {
    return this.pending > 0 || this.externalRun;
  }
  /** The session's context size now: the tokens of its last model call, as
   * the harness last reported them; undefined when unknown. */
  get contextTokens() {
    return this.context.tokens;
  }
  get working() {
    return !this.quiet();
  }
  get open() {
    return !this.closed;
  }
  /** The thinking level it was put on; empty while it runs on the harness's own. */
  get effort() {
    return this.chosen.effort ?? "";
  }
  /** Resolves once nothing runs, waits to run or waits for its answer:
   * unlike `busy`, it waits out the end of the turn after a final `send` too. */
  idle(): Promise<void> {
    if (this.quiet()) return Promise.resolve();
    return new Promise((resolve) => this.idlers.push(resolve));
  }

  /** Sends one user message, whose turn runs on `model` of the provider and
   * thinking level `effort` when given. Resolves when it, and anything sent
   * after it, has been answered, or a final message ended the work. */
  send(
    text: string,
    activity: ActivityReceipt = {},
    model?: string,
    effort?: string,
    /** A synced level the turn must run on, or it fails before its prompt. */
    kept?: string,
    turn: Turn = {},
  ): Promise<Settled> {
    if (this.closed)
      return Promise.resolve({ ok: false, error: "The session was closed" });
    if (this.quiet()) this.beginWork();
    this.pending++;
    let waiter!: Waiter;
    const settled = new Promise<Settled>((resolve) => {
      waiter = resolve;
      this.waiters.push(resolve);
    });
    if (this.steers(model, effort))
      void this.steer(text, activity, waiter, model, effort, kept, turn);
    else {
      this.queue.push({
        ...turn,
        text,
        ...(activity.delivered ? { delivered: activity.delivered } : {}),
        ...(activity.accepted ? { accepted: activity.accepted } : {}),
        ...(activity.current ? { current: activity.current } : {}),
        ...(activity.refresh ? { refresh: activity.refresh } : {}),
        waiter,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(kept ? { kept } : {}),
      });
      this.acknowledge(activity, waiter, true);
      void this.pump();
    }
    return settled;
  }

  /** Whether a message sent now on `model` and `effort` steers the running
   * turn rather than waiting for a turn of its own. A steer cannot change the
   * model or level, and must not pass a queued turn. */
  private steers(model?: string, effort?: string) {
    return (
      this.prompting &&
      !this.closed &&
      !this.stopped &&
      !this.ending &&
      !!this.acp.hooks.steering &&
      !this.queue.length &&
      (!model || model === this.model) &&
      (!effort || effort === this.level)
    );
  }

  /** Steers the running turn with `text`, once goose has named its run, or
   * declines it: unlike `send`, it never queues the message for a turn of
   * its own. Resolves with the message's answer once the turn took it, or
   * with undefined. The turn keeps the burst's error and text, to say them
   * once; the message gets only `ok`. */
  steerRun(
    text: string,
    activity: ActivityReceipt,
    model?: string,
    effort?: string,
  ): Promise<Readonly<{ settled: Promise<Settled> }> | undefined> {
    if (!this.runId || !this.steers(model, effort))
      return Promise.resolve(undefined);
    this.pending++;
    let waiter!: Waiter;
    const settled = new Promise<Settled>((resolve) => {
      waiter = resolve;
      this.waiters.push(resolve);
    });
    return new Promise((took) => {
      void this.steer(
        text,
        activity,
        waiter,
        model,
        effort,
        undefined,
        {},
        (steered) => took(steered ? { settled } : undefined),
      );
    });
  }

  /** Whether the work running now, if any, still runs unstopped and
   * unfinished when asked later; work after it is not that work. */
  current(): () => boolean {
    const active = () =>
      !this.stopped &&
      !this.quiet() &&
      (!this.externalReserved || this.externalRun);
    const generation = active() ? this.generation : -1;
    return () => this.generation === generation && active();
  }

  /** The exact work's cancellation, already aborted before any work starts. */
  get signal(): AbortSignal {
    return (
      this.work?.signal ?? AbortSignal.abort(new Error("The turn has ended"))
    );
  }

  /** Delegated runs report that they ended, without a completion outcome. */
  get normalCompletionReason(): string | undefined {
    return this.externalRun ? undefined : ACP_NORMAL_COMPLETION;
  }

  private beginWork() {
    this.work = new AbortController();
    this.normalCompletion = undefined;
  }

  private abortWork(normal = false) {
    this.work?.abort(
      new Error(normal ? ACP_NORMAL_COMPLETION : "The turn has ended"),
    );
  }

  /** A final message succeeded: the work counts as done at once, and the
   * turn of tool call `call` ends, unless another message is still waiting
   * for its answer. */
  finished(call?: string) {
    if (this.pending !== 1 || this.queue.length || this.steering.size) return;
    this.settle({ ok: true, answered: true }, this.normalCompletion !== false);
    if (this.prompting && call) this.ending = call;
  }

  /** Stops the work: the running turn, as ACP's `session/cancel` does, and
   * the messages waiting for a turn after it, which the harness cannot stop
   * apart. A turn not yet sent is never sent. The work then ends as the
   * harness ends it; a message sent before it has runs as a new turn after. */
  interrupt() {
    if (!this.working || this.closed) return;
    this.generation++;
    this.abortWork();
    this.queue.length = 0;
    this.steered = Promise.resolve();
    this.stopped = {
      waiters: [...this.waiters],
      receipts: new Set(this.active.values()),
    };
    this.acp.notify("session/cancel", { sessionId: this.id });
  }

  /** Leaving voice cancels only its delegated work. Typed work, including
   * messages queued behind that delegation, keeps its turn. */
  interruptExternalRun() {
    if (!this.externalRun || this.closed || this.stopped) return;
    this.generation++;
    this.abortWork();
    this.stopped = { waiters: [], receipts: new Set() };
    this.acp.notify("session/cancel", { sessionId: this.id });
  }

  /** A Buzz tool that answers, such as `send`, succeeded. */
  answered() {
    this.acted = true;
  }

  /** Called by the process with each `session/update` for this session. */
  update(update: Record<string, unknown>) {
    try {
      this.observe?.(update, this.prompting);
    } catch (error) {
      console.error(
        `${this.acp.hooks.label} could not observe an update`,
        error,
      );
    }
    const kind = update.sessionUpdate;
    // Kept while it reopens too, before its owner is attached.
    if ((this.parity || this.reopening) && kind === "config_option_update") {
      this.replace(update.configOptions);
      return;
    }
    if (kind === "session_info_update" && typeof update.title === "string")
      this.title = update.title.trim() || this.title;
    // A replay is the session's past: nothing in it is new work.
    if (this.replaying) return;
    // A cancel before goose has the final message's result would save that
    // call as interrupted. goose reports a batch's results together, once
    // every call in it has one, and keeps them when the turn is cancelled.
    if (
      typeof this.ending === "string" &&
      kind === "tool_call_update" &&
      update.toolCallId === this.ending &&
      (update.status === "completed" || update.status === "failed")
    ) {
      this.ending = true;
      this.acp.notify("session/cancel", { sessionId: this.id });
    }
    // ACP's `used` is the tokens of the session's last model call.
    if (kind === "usage_update") this.context.report(update.used);
    if (kind === "agent_message_chunk" && !this.acted) {
      const content = update.content as { text?: unknown } | undefined;
      if (typeof content?.text === "string")
        this.written = (this.written + content.text).slice(0, WRITTEN_LIMIT);
    }
    if (kind === "session_info_update") {
      const title = typeof update.title === "string" ? update.title.trim() : "";
      const named = this.named;
      if (title && named) {
        this.named = undefined;
        named(title);
      }
    }
    // `undefined` from the hook means no run is active: keep it.
    const { steering } = this.acp.hooks;
    const runId = steering ? steering.runId(update) : null;
    if (runId !== null) {
      if (this.externalRuns && !this.prompting && runId !== this.runId) {
        // A queued tool from an earlier delegated run has no authority in
        // its successor, even when the harness skips the idle notification.
        this.generation++;
        // Each delegated run's tools get their own cancellation, which ends
        // with that run; typed work after it starts a fresh one.
        this.abortWork();
        if (runId) this.beginWork();
        // Delegated results belong to voice, not the next queued text turn.
        this.acted = false;
        this.written = "";
        this.lastStep = "";
        if (!runId) this.stopped = undefined;
      }
      this.runId = runId;
      if (runId) {
        this.confirmPrompt?.();
        this.ranAs(runId);
      }
      if (this.externalRuns && !runId) {
        this.wake();
        void this.pump();
      }
    }
    if (kind === "session_info_update" || runId !== null) return;
    const actionId =
      kind === "tool_call" && typeof update.toolCallId === "string"
        ? update.toolCallId
        : undefined;
    if (actionId && !this.actions.has(actionId)) {
      this.actions.add(actionId);
      if (this.prompting && !this.stopped)
        this.actionReceipt?.action?.(actionId);
    }
    const step = stepLabel(update);
    if (!step) return;
    const label = `${step.tool}\u0000${step.target ?? ""}\u0000${step.origin ?? ""}`;
    if (label === this.lastStep) return;
    this.lastStep = label;
    for (const receipt of this.active.values())
      receipt.step?.(step.tool, step.target, step.origin);
  }

  /** Ends the session's work with `error`; nothing more is sent to it. */
  fail(error: string) {
    this.closed = true;
    this.queue.length = 0;
    this.settle({ ok: false, error });
  }

  private async steer(
    text: string,
    activity: ActivityReceipt,
    waiter: Waiter,
    model?: string,
    effort?: string,
    kept?: string,
    turn: Turn = {},
    /** Told whether the steer took the message, for `steerRun`: one it
     * didn't take is discarded rather than queued. */
    took?: (steered: boolean) => void,
  ) {
    let steered = true;
    this.steering.add(waiter);
    const prior = this.steered;
    let release!: () => void;
    this.steered = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Work the owner stopped, or that ended meanwhile, takes no more.
    const live = () =>
      this.waiters.includes(waiter) && !this.stopped?.waiters.includes(waiter);
    try {
      await prior;
      if (!live()) return;
      const runId =
        this.runId ??
        (this.prompting && !took
          ? await new Promise<string | undefined>((resolve) =>
              this.runWaiters.push(resolve),
            )
          : undefined);
      let said = text;
      try {
        if (activity.refresh) said = steerPrompt(await activity.refresh());
      } catch (error) {
        if (live()) this.discard(waiter, errorMessage(error), codeOf(error));
        return;
      }
      if (!live()) return;
      if (activity.current && !activity.current()) {
        this.discard(waiter);
        return;
      }
      const { steering } = this.acp.hooks;
      if (runId && steering) {
        try {
          activity.accepted?.();
          // A steer reply acknowledges queueing, not model consumption. Until
          // the next native prompt, either request may own a fresh action.
          this.actionReceipt = undefined;
          await steering.steer(this.acp, this.id, runId, said);
          if (live()) {
            activity.delivered?.();
            const owner = this.owner;
            this.acknowledge(activity, waiter);
            if (took) this.owner = owner;
          }
          return;
        } catch {
          // The turn ended, or another took its place: run it as the next.
        }
      }
      if (took) {
        steered = !live();
        if (!steered) this.discard(waiter);
      } else if (live()) {
        const next = this.queue.findIndex(
          (turn) =>
            turn.waiter &&
            this.waiters.indexOf(turn.waiter) > this.waiters.indexOf(waiter),
        );
        this.queue.splice(next < 0 ? this.queue.length : next, 0, {
          ...turn,
          text,
          ...(activity.delivered ? { delivered: activity.delivered } : {}),
          ...(activity.accepted ? { accepted: activity.accepted } : {}),
          ...(activity.current ? { current: activity.current } : {}),
          ...(activity.refresh ? { refresh: activity.refresh } : {}),
          waiter,
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          // As a turn of its own, it is checked and routed like any other.
          ...(kept ? { kept } : {}),
        });
        this.acknowledge(activity, waiter, true);
      }
    } finally {
      took?.(steered);
      release();
      this.steering.delete(waiter);
      // Runs the next turn, or ends work whose turn ended during the steer.
      void this.pump();
    }
  }

  /** Ends one request the harness never saw, leaving the rest of the work:
   * unsent, or failed with `error` when it was refused before its prompt.
   * Either way it is undelivered, so what it carried comes back for the next
   * turn. */
  private discard(waiter: Waiter, error?: string, code?: number) {
    this.withdraw(waiter);
    this.waiters = this.waiters.filter((pending) => pending !== waiter);
    this.pending = this.waiters.length;
    if (this.owner === waiter) this.owner = this.waiters.at(-1);
    for (const [scope, receipt] of this.active)
      if (receipt.current && !receipt.current()) this.active.delete(scope);
    waiter(
      error
        ? {
            ok: false,
            error,
            ...(code === undefined ? {} : { code }),
            undelivered: true,
          }
        : { ok: true, undelivered: true },
    );
  }

  private get handingOff() {
    return [...this.steering].some(
      (waiter) =>
        this.waiters.includes(waiter) &&
        !this.stopped?.waiters.includes(waiter),
    );
  }

  private async pump() {
    if (
      this.prompting ||
      this.handingOff ||
      this.externalReserved ||
      this.externalRun
    )
      return;
    this.prompting = true;
    try {
      while (this.queue.length && !this.handingOff && !this.closed) {
        this.ending = undefined;
        // Stopped work has ended, and messages sent since run as new work.
        if (this.stopped) this.endStopped();
        if (!this.work || this.work.signal.aborted) this.beginWork();
        const {
          text,
          model,
          effort,
          kept,
          current,
          refresh,
          waiter,
          delivered,
          accepted,
          build,
          source = {},
          route,
        } = this.queue.shift() ?? { text: "" };
        // Built from what the harness has, so a failed turn's messages go again.
        const from = this.covered;
        let through: Mark | undefined;
        let prompted = false;
        // Signed out says nothing of whether a resumed session still loads.
        let signedOut = false;
        try {
          if (this.beforeTurn) await this.beforeTurn();
          // A model route chooses as its turn starts.
          const chosen = route ? await route() : { model, effort };
          if (!chosen) {
            if (waiter) this.discard(waiter);
            continue;
          }
          // A level can't be cleared in place, so a routed turn that names
          // none runs on, and records, the one the session has.
          await this.select(
            chosen.model,
            chosen.effort || (route ? this.level || undefined : undefined),
          );
          // A harness may ignore a level its model lacks, and keep one across
          // a model switch without its being set again.
          if (kept && !this.offered.includes(kept))
            throw new Error(
              unsupportedSynced(
                "effort",
                kept,
                `${this.acp.hooks.label}'s ${this.model || "default model"}`,
              ),
            );
          let prompt = text;
          if (build) {
            const built = await build(from, this.parity?.pinned as never);
            // Nothing is left to send.
            if (!built) {
              if (waiter) this.discard(waiter);
              continue;
            }
            ({ text: prompt, through } = built);
          } else if (refresh) prompt = await refresh();
          // The owner stopped it while its provider switch was going.
          if (this.stopped) {
            this.cancelEnded();
            continue;
          }
          // Closed meanwhile: nothing more is sent to it.
          if (this.closed) break;
          if (current && !current()) {
            if (waiter) this.discard(waiter);
            continue;
          }
          const refused = this.parity?.refuse?.(
            this.state,
            { ...(model ? { model } : {}), ...(effort ? { effort } : {}) },
            source,
          );
          // Only its own request fails: queued ones still run.
          if (refused) {
            if (waiter) this.discard(waiter, refused);
            else this.lastFailure = { error: refused };
            continue;
          }
          accepted?.();
          this.confirmPrompt = () => {
            this.confirmPrompt = undefined;
            delivered?.();
          };
          prompted = true;
          if (waiter) this.sent(waiter);
          const lead = this.preamble;
          const { stopReason } = (await this.prompt(
            lead ? `${lead}\n\n${prompt}` : prompt,
          )) as { stopReason?: string };
          this.normalCompletion =
            this.normalCompletion !== false && stopReason === "end_turn";
          this.confirmPrompt?.();
          // A rejected prompt never reached the model: the next one leads.
          this.preamble = "";
          if (stopReason === "cancelled") this.cancelEnded();
          if (stopReason === "refusal")
            this.lastFailure = {
              error: `${this.acp.hooks.label} refused the request`,
            };
          // A stop wins over the answer, whatever it says.
          // Buzz's own cancel after a final send ends the turn as done.
          const ended = stopReason === "cancelled" && this.ending === true;
          if ((SUCCESS.has(stopReason ?? "") || ended) && !this.stopped) {
            this.succeeded = true;
            // Only when nothing else committed since this turn was built.
            if (through !== undefined && from === this.covered) {
              this.covered = through;
              this.parity?.commit(through);
            }
          }
        } catch (error) {
          // Refused before the harness saw it: only that request fails.
          if (!prompted && waiter) {
            this.discard(waiter, errorMessage(error), codeOf(error));
            continue;
          }
          this.normalCompletion = false;
          const code = codeOf(error);
          signedOut = code === AUTH_REQUIRED;
          this.lastFailure = {
            error: errorMessage(error),
            ...(code === undefined ? {} : { code }),
          };
        } finally {
          this.confirmPrompt = undefined;
          this.actionReceipt = undefined;
        }
        if (prompted && this.resumed && !this.succeeded && !signedOut)
          this.parity?.lost();
      }
    } finally {
      this.prompting = false;
      this.ending = undefined;
      this.runId = undefined;
      this.ranAs(undefined);
    }
    if (!this.steering.size && !this.closed) this.done();
    this.wake();
  }

  /** Sends a turn's prompt. One the harness refused as `heldByOther` goes again
   * until it is taken, the work stops, or `HELD_RETRY_MS` has passed. */
  private async prompt(text: string): Promise<unknown> {
    const signal = this.work?.signal;
    const deadline = Date.now() + HELD_RETRY_MS;
    for (let wait = 100; ; wait = Math.min(wait * 2, 1_000)) {
      try {
        return await this.acp.request("session/prompt", {
          sessionId: this.id,
          prompt: [{ type: "text", text }],
        });
      } catch (error) {
        if (
          !this.acp.hooks.heldByOther?.(error) ||
          Date.now() + wait > deadline
        )
          throw error;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, wait);
        signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
      // Stopped or closed while it waited: the harness never took it.
      if (signal?.aborted || this.closed) {
        this.confirmPrompt = undefined;
        return { stopReason: "cancelled" };
      }
    }
  }

  /** Puts the session on the provider, model and thinking level chosen now,
   * or `model` of that provider and level `effort`. A steer joins the running
   * turn, so a change waits for the next. */
  async select(model?: string, effort?: string) {
    if (this.parity?.configOptions) {
      this.model = model ?? "";
      this.level = effort ?? "";
      // The model first: the efforts offered can depend on it.
      await this.setOption("model", this.model);
      await this.setOption("effort", this.level);
      return;
    }
    const chosen = this.choice?.();
    if (!chosen) return;
    const want = {
      ...chosen,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    };
    this.model = want.model;
    this.level = want.effort ?? "";
    await this.acp.hooks.select?.(this.acp, this, want);
  }

  /** Notes the thinking levels in a `session/new` or
   * `session/set_config_option` answer, which list the current model's. */
  offer({ configOptions = [] }: ConfigOptions) {
    const option = configOptions.find(
      (item) => item.category === "thought_level",
    );
    this.levels = values(option?.options).map(({ value }) => value);
  }
  /** Sets one option to `value` when its control offers it; a value it
   * doesn't offer leaves the harness's current one. */
  private async setOption(field: "model" | "effort", value: string) {
    const control = this.state[field];
    if (!value || !control || control.currentValue === value) return;
    if (!offers(control, value)) return;
    this.parity?.setting();
    const result = (await this.acp.request(
      "session/set_config_option",
      { sessionId: this.id, configId: control.id, value },
      REQUEST_TIMEOUT_MS,
    )) as { configOptions?: unknown } | undefined;
    this.overridden = { ...this.overridden, [field]: true };
    this.replace(result?.configOptions);
  }
  /** Whether the running turn or one queued sets `field` off its default. */
  sets(field: "model" | "effort") {
    const running = field === "model" ? this.model : this.level;
    return (
      (this.prompting && !!running) || this.queue.some((turn) => !!turn[field])
    );
  }
  /** Replaces the whole option state with the harness's latest. */
  replace(raw: unknown) {
    if (raw === undefined) return;
    this.state = optionState(raw);
    if (!this.replaying) this.parity?.onState?.(this.state);
  }

  /** The levels a kept one must be among: a pinned session's whole option
   * state, groups flattened, else what the last config answer listed. */
  private get offered() {
    if (!this.parity) return this.levels;
    return this.state.effort?.options.map(({ value }) => value) ?? [];
  }

  private ranAs(runId: string | undefined) {
    for (const resolve of this.runWaiters.splice(0)) resolve(runId);
  }
  private acknowledge(
    activity: ActivityReceipt,
    waiter: Waiter,
    queued = false,
  ) {
    if (this.waiters.includes(waiter)) this.owner = waiter;
    // Watches and timers have no message activity: they must not hide a mention.
    if (!activity.step) return;
    const scope = activity.activityScope ?? "conversation";
    const prior = this.active.get(scope);
    if (queued) this.displaced.set(waiter, { scope, prior, activity });
    else prior?.superseded?.();
    this.active.set(scope, activity);
    this.lastStep = "";
    activity.acknowledged?.();
  }
  /** A queued request reached the harness: the receipt it displaced is
   * superseded. */
  private sent(waiter: Waiter) {
    this.actionReceipt = this.displaced.get(waiter)?.activity;
    this.displaced.get(waiter)?.prior?.superseded?.();
    this.displaced.delete(waiter);
  }
  /** A queued request left before the harness saw it: its scope goes back to
   * the receipt it displaced, unless a later request has the scope now. */
  private withdraw(waiter: Waiter) {
    const entry = this.displaced.get(waiter);
    if (!entry) return;
    this.displaced.delete(waiter);
    for (const later of this.displaced.values())
      if (later.prior === entry.activity) later.prior = entry.prior;
    if (this.active.get(entry.scope) !== entry.activity) return;
    // The next step shows on the receipt given back, even one seen before.
    this.lastStep = "";
    if (entry.prior) this.active.set(entry.scope, entry.prior);
    else this.active.delete(entry.scope);
  }
  private done() {
    // Work that wrote text and never answered in Buzz answered only the
    // harness: a model that forgot `send`, or one that cannot reach its provider.
    const text = this.acted || this.stopped ? "" : this.written.trim();
    const failure = this.lastFailure;
    this.settle(
      {
        ...(failure?.error ? { ok: false, ...failure } : { ok: true }),
        ...(text ? { text } : {}),
        ...(this.acted ? { answered: true } : {}),
        ...(!failure?.error && this.stopped?.ended ? { stopped: true } : {}),
      },
      this.normalCompletion === true,
    );
  }
  /** The owner's cancel ended the turn, if it was stopping it. */
  private cancelEnded() {
    if (this.stopped) this.stopped.ended = true;
  }
  /** Settles the work the owner stopped, leaving messages sent since. */
  private endStopped() {
    const stopped = this.stopped;
    if (!stopped) return;
    this.stopped = undefined;
    const failure = this.lastFailure;
    this.lastFailure = undefined;
    this.acted = false;
    this.written = "";
    for (const [scope, receipt] of this.active)
      if (stopped.receipts.has(receipt)) this.active.delete(scope);
    for (const waiter of stopped.waiters) this.displaced.delete(waiter);
    const owner =
      this.owner && stopped.waiters.includes(this.owner)
        ? this.owner
        : stopped.waiters.at(-1);
    if (this.owner === owner) this.owner = undefined;
    this.waiters = this.waiters.filter(
      (waiter) => !stopped.waiters.includes(waiter),
    );
    this.pending = this.waiters.length;
    for (const resolve of stopped.waiters)
      resolve(
        resolve === owner && failure?.error
          ? { ok: false, ...failure }
          : {
              ok: !failure?.error,
              ...(!failure?.error && stopped.ended ? { stopped: true } : {}),
            },
      );
  }
  private settle(settled: Settled, normal = false) {
    this.abortWork(
      normal &&
        settled.ok &&
        !this.closed &&
        !this.stopped &&
        !this.lastFailure,
    );
    this.pending = 0;
    this.active.clear();
    this.actionReceipt = undefined;
    this.displaced.clear();
    this.lastFailure = undefined;
    this.acted = false;
    this.written = "";
    this.stopped = undefined;
    const owner = this.owner ?? this.waiters.at(-1);
    this.owner = undefined;
    for (const resolve of this.waiters.splice(0))
      resolve(
        resolve === owner
          ? settled
          : { ok: settled.ok, ...(settled.stopped ? { stopped: true } : {}) },
      );
    this.wake();
  }
  private quiet() {
    return (
      this.closed ||
      (!this.externalRun &&
        !this.prompting &&
        !this.steering.size &&
        !this.pending &&
        !this.queue.length)
    );
  }
  private wake() {
    if (this.closed || !this.externalRun)
      for (const resolve of this.externalIdlers.splice(0)) resolve();
    if (!this.quiet()) return;
    this.abortWork();
    this.generation++;
    for (const resolve of this.idlers.splice(0)) resolve();
  }
}
