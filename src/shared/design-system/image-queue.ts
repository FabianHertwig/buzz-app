// Work for small images that mount in bulk. A channel full of custom emoji can
// mount hundreds in one frame of a scroll; starting every load there, and
// shrinking each one, blocks many frames. This spreads that work over frames,
// only for images near view, and leaves what can wait until scrolling stops.

const SCROLL_IDLE_MS = 150;
/** Loads started per frame. Each costs a fraction of a millisecond on the main
 * thread, so a scrolling frame keeps most of its time. */
const LOADS_WHILE_SCROLLING = 8;
const LOADS_AT_REST = 24;
const TOUCH_UPS_AT_REST = 8;

/** Loads start up to this far outside the scroller that holds the image, as
 * a share of its height, so an image is there when the reader arrives. */
const AHEAD = "100% 0px";

type Job = { element: Element; run: () => void; ready: Set<Job> };
/** The job each element waits on. Those that may run are also in their ready
 * set, in mount order: a load until the observer reports it far from view, so
 * a long list that mounts whole loads only what the reader reaches, and a
 * touch-up once it is in view. */
const waiting = new WeakMap<Element, Job>();
const loads = new Set<Job>();
const touchUps = new Set<Job>();
/** Loads no observer watches yet. */
const unwatched = new Set<Job>();
const inView = new WeakSet<Element>();
let frame: number | undefined;

// A scroll counts only when the reader drives it: with the wheel, a touch, a
// held pointer (a scrollbar, a selection dragged past the edge) or a key, and
// while it coasts after. A jump or a restored position scrolls once to rows
// that should paint at once.
const SCROLL_KEYS = [
  "ArrowUp",
  "ArrowDown",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  " ",
];
let hand: Node | undefined;
let handAt = Number.NEGATIVE_INFINITY;
let held = false;
let moved: Node | undefined;
let movedAt = Number.NEGATIVE_INFINITY;

const recent = (at: number) => performance.now() - at < SCROLL_IDLE_MS;

if (typeof document !== "undefined") {
  const options = { capture: true, passive: true };
  const touch = ({ target }: Event) => {
    hand = target as Node;
    handAt = performance.now();
  };
  document.addEventListener("wheel", touch, options);
  document.addEventListener("touchmove", touch, options);
  document.addEventListener(
    "keydown",
    (event) => {
      if (SCROLL_KEYS.includes(event.key)) touch(event);
    },
    options,
  );
  document.addEventListener(
    "pointerdown",
    ({ target }) => {
      hand = target as Node;
      held = true;
    },
    options,
  );
  const release = () => {
    held = false;
  };
  document.addEventListener("pointerup", release, options);
  document.addEventListener("pointercancel", release, options);
  // Scroll events don't bubble, but they are captured.
  document.addEventListener(
    "scroll",
    ({ target }) => {
      const scroller = target as Node;
      const driven =
        (held || recent(handAt)) && hand && scroller.contains(hand);
      if (!driven && !(scroller === moved && recent(movedAt))) return;
      moved = scroller;
      movedAt = performance.now();
    },
    options,
  );
}

/** Whether the reader is scrolling: anything, or what holds `element`. */
export function scrolling(element?: Node) {
  return recent(movedAt) && (!element || (moved?.contains(element) ?? false));
}

function drop(job: Job) {
  const { element, ready } = job;
  if (waiting.get(element) !== job) return;
  ready.delete(job);
  waiting.delete(element);
  if (unwatched.delete(job)) return;
  inWindow?.unobserve(element);
  if (ready === loads) nearView(element).unobserve(element);
}

/** Runs up to `count` ready jobs, those in view first. */
function take(ready: Set<Job>, count: number) {
  let left = count;
  for (const shown of [true, false])
    for (const job of ready) {
      if (left <= 0) return;
      if (shown && !inView.has(job.element)) continue;
      drop(job);
      job.run();
      left--;
    }
}

function work() {
  frame = undefined;
  const moving = scrolling();
  take(loads, moving ? LOADS_WHILE_SCROLLING : LOADS_AT_REST);
  if (!moving) take(touchUps, TOUCH_UPS_AT_REST);
  // Only loads that outlast their first frame are worth watching, and finding
  // their scroller here reads styles once a frame, not once a mount.
  for (const { element } of unwatched) {
    watchShown(element);
    nearView(element).observe(element);
  }
  unwatched.clear();
  schedule();
}

function schedule() {
  if (frame === undefined && (loads.size || touchUps.size))
    frame = requestAnimationFrame(work);
}

function near(entries: IntersectionObserverEntry[]) {
  for (const { target, isIntersecting } of entries) {
    const job = waiting.get(target);
    if (isIntersecting) job?.ready.add(job);
    else job?.ready.delete(job);
  }
  schedule();
}

function shown(entries: IntersectionObserverEntry[]) {
  for (const { target, isIntersecting } of entries)
    if (isIntersecting) inView.add(target);
    else inView.delete(target);
  near(entries.filter(({ target }) => waiting.get(target)?.ready === touchUps));
}

/** What scrolls each element's children, found once per row: every emoji in a
 * message shares its ancestors. */
const scrollers = new WeakMap<Element, Element | null>();
function scrollerOf(element: Element) {
  const path: Element[] = [];
  let scroller: Element | null = null;
  for (let at = element.parentElement; at; at = at.parentElement) {
    const known = scrollers.get(at);
    if (known !== undefined) {
      scroller = known;
      break;
    }
    path.push(at);
    if (/auto|scroll|overlay/.test(getComputedStyle(at).overflowY)) {
      scroller = at;
      break;
    }
  }
  for (const at of path) scrollers.set(at, scroller);
  return scroller;
}

// An observer's margin reaches past its root only, not past a scroller inside
// it, so each scroller gets its own.
const nearScroller = new WeakMap<Element, IntersectionObserver>();
let nearWindow: IntersectionObserver | undefined;
let inWindow: IntersectionObserver | undefined;
function nearView(element: Element) {
  const root = scrollerOf(element);
  if (!root) {
    nearWindow ??= new IntersectionObserver(near, { rootMargin: AHEAD });
    return nearWindow;
  }
  let views = nearScroller.get(root);
  if (!views) {
    views = new IntersectionObserver(near, { root, rootMargin: AHEAD });
    nearScroller.set(root, views);
  }
  return views;
}

function watchShown(element: Element) {
  inWindow ??= new IntersectionObserver(shown);
  inWindow.observe(element);
}

/** One job per element. */
function add(job: Job) {
  waiting.set(job.element, job);
  return () => drop(job);
}

/** Runs `start` in a coming frame unless `element` is far from view, those in
 * view first. Returns a cancel, so a row that scrolls past first loads
 * nothing. */
export function queueLoad(element: Element, start: () => void) {
  if (typeof IntersectionObserver === "undefined") {
    start();
    return () => {};
  }
  const job = { element, run: start, ready: loads };
  // A load doesn't wait for a report, which comes a frame late: in a fast
  // scroll that frame is the one the image is seen in.
  loads.add(job);
  unwatched.add(job);
  schedule();
  return add(job);
}

/** Runs `run` once `element` is in view and the reader is not scrolling, for
 * work the image can be shown without. Returns a cancel. */
export function queueTouchUp(element: Element, run: () => void) {
  watchShown(element);
  return add({ element, run, ready: touchUps });
}
