/**
 * The tour's "Tidy it up", performed: the sidebar glides to the card that
 * trims the most, so the change is unmistakable, then every card trims together
 * at a steady pace. A card qualifies while it shows everything only because the tour
 * is unanswered and it holds more than the default.
 */

const listeners = new Set<() => void>();
const emit = () => {
  for (const listener of listeners) listener();
};
/** Trim pace: each hidden row adds this much, within the floor and ceiling. */
const PER_ROW = 60;
const FLOOR = 500;
const CEILING = 1500;

type Untidy = { rows: HTMLElement; trims: number; keep: () => void };
// Cards that would trim, by key: their rows, how many rows they hide, and how
// to save them full instead.
const untidy = new Map<string, Untidy>();
// Cards kept full until the show reaches them, once the tour is answered.
let held: ReadonlySet<string> = new Set();

export const tidyShow = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  /** Whether any card would trim, so the tour asks. */
  pending: () => untidy.size > 0,
  held: (key: string) => held.has(key),
  /** A card that would trim registers its rows, how many it hides, and how to
   * keep it full, while it would. */
  register(key: string, rows: HTMLElement, trims: number, keep: () => void) {
    const card = { rows, trims, keep };
    untidy.set(key, card);
    emit();
    return () => {
      if (untidy.get(key) !== card) return;
      untidy.delete(key);
      emit();
    };
  },
};

const release = (keys: Iterable<string>) => {
  const next = new Set(held);
  for (const key of keys) next.delete(key);
  held = next;
  emit();
};

/** Wait for the target's own event (not a descendant's), or the fallback. */
const until = (target: EventTarget, event: string, fallback: number) =>
  new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      target.removeEventListener(event, heard);
      resolve();
    };
    const heard = (event: Event) => {
      if (event.target === target || target === window) done();
    };
    const timer = setTimeout(done, fallback);
    target.addEventListener(event, heard);
  });

/** The tour's "Stay messy": every card that would trim saves full, as if the
 * person had sized it so, then the tour is answered. Cards that grow later, or
 * are new, start at the default. */
export function keepMessy(answer: () => void) {
  for (const card of [...untidy.values()]) card.keep();
  answer();
}

/** A card that can be seen now: still in the page, and not in a collapsed
 * workspace or a hidden sidebar. */
const inView = (rows: HTMLElement) =>
  rows.isConnected && !rows.closest("[hidden], [inert]");

/**
 * Answer the tour with `answer`, then trim. Cards stay full until the trim,
 * so an answer saved mid-show still trims everything the next time.
 */
export async function runTidyShow(answer: () => void) {
  const cards = [...untidy];
  const keys = cards.map(([key]) => key);
  held = new Set(keys);
  answer();
  emit();
  // Released once, whether the show trims, skips or fails partway.
  let done = false;
  const trim = () => {
    if (done) return;
    done = true;
    release(keys);
  };
  try {
    await perform(
      cards.map(([, card]) => card),
      trim,
    );
  } finally {
    trim();
  }
}

/** Glide to the card that trims most, then `trim` them all together. */
async function perform(cards: Untidy[], trim: () => void) {
  const still = globalThis.matchMedia?.(
    "(prefers-reduced-motion: reduce)",
  ).matches;
  // The glide goes to a card the person can see; collapsed ones trim unseen.
  const shown = cards.filter((card) => inView(card.rows));
  if (still || shown.length === 0) return;
  const star = shown.reduce((most, card) =>
    card.trims > most.trims ? card : most,
  ).rows;
  const card = star.closest<HTMLElement>("[data-sidebar-section]") ?? star;
  const scroller = scrollParent(card);
  const view = scroller?.getBoundingClientRect();
  const place = card.getBoundingClientRect();
  if (view && (place.top < view.top || place.bottom > view.bottom)) {
    card.scrollIntoView({ behavior: "smooth", block: "start" });
    await until(scroller ?? window, "scrollend", 700);
    // Gone while scrolling, the card has no trim to watch: trim the rest now.
    if (!star.isConnected) return;
  }
  // A steady pace, so a long card trims as calmly as a short one.
  for (const { rows, trims } of cards) {
    const pace = Math.min(CEILING, Math.max(FLOOR, trims * PER_ROW));
    rows.style.setProperty("--card-trim-duration", `${pace}ms`);
    rows.setAttribute("data-card-showcase", "");
  }
  try {
    const trimmed = until(star, "transitionend", CEILING + 200);
    trim();
    await trimmed;
  } finally {
    for (const { rows } of cards) {
      rows.removeAttribute("data-card-showcase");
      rows.style.removeProperty("--card-trim-duration");
    }
  }
}

function scrollParent(element: HTMLElement) {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if (
      /(auto|scroll)/.test(overflowY) &&
      node.scrollHeight > node.clientHeight
    )
      return node;
  }
  return undefined;
}
