// An agent's controller: what decides, for each wake Attention found or each
// message addressed to the agent, whether it starts a turn. Exactly one runs
// per agent. The built-in behavior is no controller at all: every wake goes
// on as it always has (a watch's classifier, then the agent's lanes).
//
// A controller sees a wake after the host matched it and before it queues.
// Whatever it answers, the host keeps owning the lanes, budgets, catch-up
// and delivery, so it cannot start more work than the agent's settings
// allow. A controller that throws, times out or answers something invalid
// counts as `default`: the wake goes on as if there were none.
import type { AgentKey } from "./membership";
import type { Trigger } from "./types";

/** What a controller decides for one wake. */
export type ControllerDecision =
  /** Go on as if there were no controller: a watch's classifier runs, then
   * the wake queues. */
  | Readonly<{ type: "default" }>
  /** Start the turn now, without the watch's classifier. `note` is private
   * text added to the turn, as `deliverMention`'s note is. */
  | Readonly<{ type: "turn"; note?: string }>
  /** Wake nothing. */
  | Readonly<{ type: "drop"; reason?: string }>
  /** The controller handled it itself; no turn starts. */
  | Readonly<{ type: "handled"; summary?: string }>;

/** The wakes a controller decides. Plugin wakes and the owner's delivered
 * mentions don't come here; timers come in a later change. */
export type RoutedTrigger = Extract<
  Trigger,
  { type: "mention" | "watch" | "catch-up" | "source" }
>;

export type ControllerInput = Readonly<{
  agent: Readonly<{
    key: AgentKey;
    name: string;
    pubkey: string;
    /** The agent's community, as its relay URL. */
    relay: string;
  }>;
  trigger: RoutedTrigger;
  /** Aborts when the wake is no longer wanted, its time is up, the owner
   * chooses a controller again, custody goes to another copy of the app or
   * the agent's runs end. A controller must not act after it aborts. */
  signal: AbortSignal;
  /** Host only: the controller did something the agent would see, such as
   * calling tool `name`, so a failure can't count as `default`. */
  acted?(name: string): void;
  /** Host only: whether the wake still wants this decision. Once false,
   * nothing the controller was given acts as the agent. */
  current?(): boolean;
}>;

/** The turn the host makes when a controller called tools and its own
 * answer can't apply. */
export type FallbackTurn = Readonly<{
  type: "turn";
  note: string;
  fallback: true;
}>;
/** A decision as the host applies it: the controller's answer, with the turn
 * to start instead if that answer goes stale after it called tools, or the
 * host's turn because it acted and then didn't answer. */
export type Decided =
  | (ControllerDecision & Readonly<{ ifStale?: FallbackTurn }>)
  | FallbackTurn;

export type AgentController = Readonly<{
  /** Stable id, `<plugin id>` or `<plugin id>/<id>`. */
  id: string;
  title: string;
  description?: string;
  route(
    input: ControllerInput,
  ): Promise<ControllerDecision> | ControllerDecision;
}>;

/** How long a controller may take to decide one wake. */
export const CONTROLLER_DECISION_MS = 30_000;

const DEFAULT: ControllerDecision = { type: "default" };

export const routedTrigger = (trigger: Trigger): trigger is RoutedTrigger =>
  trigger.type === "mention" ||
  trigger.type === "watch" ||
  trigger.type === "catch-up" ||
  trigger.type === "source";

/** A controller's decision, never rejecting: a failure, a timeout, an abort
 * or an invalid answer is `default`, unless the controller had already acted.
 * Then it is a turn that says what it did, so the agent neither misses the
 * wake nor repeats the work. */
export async function decide(
  controller: AgentController,
  input: Omit<ControllerInput, "signal" | "acted">,
  signal: AbortSignal,
  timeoutMs = CONTROLLER_DECISION_MS,
): Promise<Decided> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  const both = AbortSignal.any([signal, deadline.signal]);
  const acted = new Set<string>();
  const turn = (why: string): FallbackTurn => ({
    type: "turn",
    note: `The agent's controller ${why} after calling ${[...acted].join(", ")}. Those calls may have taken effect: check before repeating them.`,
    fallback: true,
  });
  const fallback = (why: string): Decided => (acted.size ? turn(why) : DEFAULT);
  try {
    // Listening before `route` runs: it may end its own say as it runs,
    // such as by removing its registration.
    const stopped = new Promise<undefined>((resolve) => {
      if (both.aborted) resolve(undefined);
      else
        both.addEventListener("abort", () => resolve(undefined), {
          once: true,
        });
    });
    const answer = await Promise.race([
      Promise.resolve(
        controller.route({
          ...input,
          signal: both,
          acted: (name) => acted.add(name),
        }),
      ),
      stopped,
    ]);
    if (answer === undefined)
      return fallback(
        deadline.signal.aborted ? "ran out of time" : "was stopped",
      );
    if (!valid(answer)) return fallback("answered something invalid");
    // Kept in case the answer is stale by the time it applies, so the agent
    // still hears of the calls.
    return acted.size
      ? {
          ...own(answer),
          ifStale: turn("answered, but no longer decides this wake,"),
        }
      : own(answer);
  } catch (error) {
    console.warn(`Controller ${controller.id} could not decide a wake`, error);
    return fallback("failed");
  } finally {
    clearTimeout(timer);
  }
}

/** The answer's own fields only, so a controller can't pass for the host. */
function own(answer: ControllerDecision): ControllerDecision {
  switch (answer.type) {
    case "default":
      return DEFAULT;
    case "turn":
      return answer.note === undefined
        ? { type: "turn" }
        : { type: "turn", note: answer.note };
    case "drop":
      return answer.reason === undefined
        ? { type: "drop" }
        : { type: "drop", reason: answer.reason };
    case "handled":
      return answer.summary === undefined
        ? { type: "handled" }
        : { type: "handled", summary: answer.summary };
  }
}

function valid(answer: unknown): answer is ControllerDecision {
  if (!answer || typeof answer !== "object") return false;
  const { type } = answer as { type?: unknown };
  const text = (key: string) => {
    const value = (answer as Record<string, unknown>)[key];
    return value === undefined || typeof value === "string";
  };
  switch (type) {
    case "default":
      return true;
    case "turn":
      return text("note");
    case "drop":
      return text("reason");
    case "handled":
      return text("summary");
    default:
      return false;
  }
}

/** Controllers registered on this copy of Buzz, by id. */
export class Controllers {
  private readonly byId = new Map<
    string,
    Readonly<{ controller: AgentController; registration: object }>
  >();
  /** `removed` hears each removal at once, so decisions under it stop. */
  constructor(private readonly removed: () => void = () => {}) {}
  add(controller: AgentController): () => void {
    if (this.byId.has(controller.id))
      throw new Error(
        `A controller named ${controller.id} is already registered`,
      );
    // New for each registration, even of the same object again, so a
    // decision made under an earlier one has no say.
    const entry = Object.freeze({ controller, registration: {} });
    this.byId.set(controller.id, entry);
    return () => {
      if (this.byId.get(controller.id) !== entry) return;
      this.byId.delete(controller.id);
      this.removed();
    };
  }
  get(id: string | undefined): AgentController | undefined {
    return id === undefined ? undefined : this.byId.get(id)?.controller;
  }
  /** The current registration of controller `id`. */
  registration(id: string | undefined): object | undefined {
    return id === undefined ? undefined : this.byId.get(id)?.registration;
  }
  list(): readonly AgentController[] {
    return [...this.byId.values()].map(({ controller }) => controller);
  }
}
