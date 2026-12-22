import { Service, type Context } from "@deepseek-ai/cordis";
import { isBundledOwner } from "../../plugins/provenance";
import type { Seen } from "../seen/service";

/** "welcome" introduces Buzz to someone new to it; "whats-new" explains a
 * change to people who used Buzz before the change. */
export type TourKind = "welcome" | "whats-new";

export type TourDeclaration = {
  /** `<plugin-id>/<name>`. Seen remembers the tour under this key, so a new
   * key shows an updated tour again. */
  key: string;
  kind: TourKind;
  /** Higher goes first among Buzz's own tours, or among other plugins'.
   * 0 by default. */
  priority?: number | undefined;
  /** The last day it can be given a turn, as a local `YYYY-MM-DD` date. One
   * with its turn keeps it past that day until it's answered or withdrawn,
   * even if something covers it as the day ends. It isn't marked seen, so a
   * later date brings it back. Without one it never expires. */
  lastDay?: string | undefined;
  /** For one that explains what the person just did, so waiting would lose the
   * moment: it shows as soon as it asks, if it's due. It neither needs nor
   * uses up the day's turn, and another tour that's open steps aside for it.
   * Ask only in answer to that action. Only for tours that ship with Buzz;
   * another plugin's takes a turn like any other. */
  immediate?: boolean | undefined;
};

/**
 * Takes turns between introductions that open on their own, such as tours, so
 * a person gets at most one a day, the most important first. One that explains
 * what they just did can be `immediate` and not wait. Anything opened only
 * because the person asked for it doesn't need a turn.
 */
export interface Tours {
  /** Declares a tour when its plugin starts, before it can show, so someone
   * new to Buzz never gets this build's news later. Tours from plugins that
   * don't ship with Buzz go after Buzz's own, whatever their priority. It's
   * removed with the plugin, or by the returned function. */
  declare(tour: TourDeclaration): () => void;
  /** Asks for a declared tour's turn while it can show; the returned function
   * withdraws the request. A tour keeps its turn for the day, so one withdrawn
   * while shown, such as behind another page, resumes when it asks again. */
  request(key: string): () => void;
  /** The key of the tour whose turn it is, if any. */
  current(): string | undefined;
  /** The person finished or closed the tour: Seen remembers it, and it gives
   * up its turn. Never call it because the tour hid or unmounted. */
  end(key: string): void;
  subscribe(listener: () => void): () => void;
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    tours?: Tours;
  }
}

/** Set once for someone whose account Buzz created: only they get welcome
 * tours, and the "what's new" tours declared when they started count as
 * seen. */
export const newToBuzzKey = "buzz.tours/new-to-buzz";

/** How long to wait after the first tour asks before choosing one, so every
 * tour due as the app opens gets a say. */
export const SETTLE_MS = 1000;

/** A day starts at 4am local time, so someone working past midnight doesn't
 * get a new tour as their day winds down. */
const DAY_STARTS_AT = 4;

/** The calendar date of the day `now` belongs to, read from the clock so it
 * turns over at 4:00 even on the days clocks change. */
const dayOf = (now: Date) =>
  new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() - (now.getHours() < DAY_STARTS_AT ? 1 : 0),
  );

/** Whether the day `now` belongs to is after `lastDay`. */
const isPast = (lastDay: string, now: Date) => {
  const day = dayOf(now);
  const two = (part: number) => String(part).padStart(2, "0");
  return (
    `${day.getFullYear()}-${two(day.getMonth() + 1)}-${two(day.getDate())}` >
    lastDay
  );
};

/** Set the day a tour first shows. */
const dayKey = (now: Date) => {
  const day = dayOf(now);
  return `buzz.tours/shown-${day.getFullYear()}-${day.getMonth() + 1}-${day.getDate()}`;
};

/** Set with the day, for the tour given that day's turn, so it keeps the turn
 * after a restart instead of the day passing with nothing shown. */
const heldKey = (day: string, key: string) =>
  `${day.replace("shown-", "held-")}-${key}`;

const untilTomorrow = (now: Date) => {
  const day = dayOf(now);
  return (
    new Date(
      day.getFullYear(),
      day.getMonth(),
      day.getDate() + 1,
      DAY_STARTS_AT,
    ).getTime() - now.getTime()
  );
};

type Identity = {
  /** The key this run created, if it did: someone new to Buzz. */
  created(): string | undefined;
  subscribe(listener: () => void): () => void;
};

export class ToursService extends Service implements Tours {
  private readonly seen: Seen;
  /** Without native identity, as in development builds, no account is ever
   * new here, so welcome tours never show. */
  private readonly identity: Identity | undefined;
  private readonly declared = new Map<
    string,
    TourDeclaration & { builtIn: boolean }
  >();
  /** The declared tours asking now. */
  private readonly requests = new Set<string>();
  /** The tour given a day's turn, and that day, until it ends. */
  private holder: { key: string; day: string } | undefined;
  /** The holder, while it asks: showing, or aside for an immediate tour. */
  private open: string | undefined;
  private turn: string | undefined;
  private settling: ReturnType<typeof setTimeout> | undefined;
  private midnight: ReturnType<typeof setTimeout> | undefined;
  private readonly listeners = new Set<() => void>();

  constructor(ctx: Context, seen: Seen, identity?: Identity) {
    super(ctx, "tours");
    this.seen = seen;
    this.identity = identity;
    ctx.effect(() => {
      const stops = [
        seen.subscribe(this.refresh),
        identity?.subscribe(this.refresh),
      ];
      this.refresh();
      return () => {
        for (const stop of stops) stop?.();
        clearTimeout(this.settling);
        clearTimeout(this.midnight);
        this.settling = this.midnight = undefined;
        this.declared.clear();
        this.requests.clear();
        this.holder = this.open = this.turn = undefined;
        this.listeners.clear();
      };
    });
  }

  declare(tour: TourDeclaration): () => void {
    const owner = this.ctx.pluginOwner;
    // The app itself has no owner; a plugin's is marked if it ships with Buzz.
    const entry = { ...tour, builtIn: !owner || isBundledOwner(owner) };
    const remove = this.ctx.effect(() => {
      this.declared.set(entry.key, entry);
      this.refresh();
      return () => {
        if (this.declared.get(entry.key) !== entry) return;
        this.declared.delete(entry.key);
        this.update();
      };
    });
    return () => void remove();
  }

  request = (key: string): (() => void) => {
    const token = Symbol(key);
    this.requests.add(key);
    this.asking.set(key, token);
    this.update();
    return () => {
      if (this.asking.get(key) !== token) return;
      this.asking.delete(key);
      this.requests.delete(key);
      this.update();
    };
  };

  /** The latest request per key, so an older withdraw can't cancel it. */
  private readonly asking = new Map<string, symbol>();

  current = (): string | undefined => this.turn;

  end = (key: string): void => {
    this.seen.mark(key);
    if (this.holder?.key === key) this.holder = undefined;
    this.update();
  };

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private refresh = () => {
    this.welcome();
    this.update();
  };

  /** Someone new to Buzz: what's new in this build is new to them anyway.
   * Seen learns the account a moment after it's created, so this runs again
   * on every change; marking is idempotent. */
  private welcome() {
    if (!this.identity?.created() || this.seen.has(newToBuzzKey) === undefined)
      return;
    this.seen.mark(newToBuzzKey);
    for (const tour of this.declared.values())
      if (tour.kind === "whats-new") this.seen.mark(tour.key);
  }

  private due(key: string) {
    const tour = this.declared.get(key);
    return (
      !!tour &&
      this.seen.has(key) === false &&
      // One with its turn keeps it, even if something covers it. Once
      // withdrawn, it's over.
      (!tour.lastDay ||
        this.turn === key ||
        this.open === key ||
        !isPast(tour.lastDay, new Date())) &&
      (tour.kind !== "welcome" || this.seen.has(newToBuzzKey) === true)
    );
  }

  private immediate(key: string) {
    const tour = this.declared.get(key);
    return tour?.immediate === true && tour.builtIn;
  }

  /** The requested tours that take turns and are due. */
  private waiting() {
    return [...this.requests].filter(
      (key) => !this.immediate(key) && this.due(key),
    );
  }

  /** Gives today's turn to the most important tour due, if none has had it. */
  private choose = () => {
    this.settling = undefined;
    const day = dayKey(new Date());
    if (this.holder || this.seen.has(day) !== false) return;
    let next: (TourDeclaration & { builtIn: boolean }) | undefined;
    for (const key of this.waiting()) {
      const tour = this.declared.get(key);
      if (
        tour &&
        (!next ||
          (tour.builtIn && !next.builtIn) ||
          (tour.builtIn === next.builtIn &&
            (tour.priority ?? 0) > (next.priority ?? 0)))
      )
        next = tour;
    }
    if (!next) return;
    this.holder = { key: next.key, day };
    this.seen.mark(heldKey(day, next.key));
    this.seen.mark(day);
    this.update();
  };

  /** A new day: yesterday's holder gives up its turn unless it's showing, and
   * waiting tours get another chance without the app restarting. */
  private dawn = () => {
    this.midnight = undefined;
    this.update();
  };

  private update() {
    const now = new Date();
    const day = dayKey(now);
    if (this.holder && !this.due(this.holder.key)) this.holder = undefined;
    if (this.holder && this.holder.day !== day) {
      // A tour that's showing as the day changes stays until the person
      // closes it, and counts as the new day's tour too.
      if (this.requests.has(this.holder.key)) {
        this.holder = { ...this.holder, day };
        this.seen.mark(heldKey(day, this.holder.key));
        this.seen.mark(day);
      } else this.holder = undefined;
    }
    if (!this.holder)
      for (const key of this.waiting())
        if (this.seen.has(heldKey(day, key)) === true)
          this.holder = { key, day };
    const waiting = this.waiting().length > 0;
    if (
      waiting &&
      !this.holder &&
      this.settling === undefined &&
      this.seen.has(day) === false
    )
      this.settling = setTimeout(this.choose, SETTLE_MS);
    if ((waiting || this.holder) && this.midnight === undefined)
      this.midnight = setTimeout(this.dawn, untilTomorrow(now));
    this.open =
      this.holder && this.requests.has(this.holder.key)
        ? this.holder.key
        : undefined;
    // The one already up stays ahead of another that asks.
    const immediate = [...this.requests].filter(
      (key) => this.immediate(key) && this.due(key),
    );
    const next =
      immediate.find((key) => key === this.turn) ?? immediate[0] ?? this.open;
    if (next === this.turn) return;
    this.turn = next;
    for (const listener of [...this.listeners]) listener();
  }
}
