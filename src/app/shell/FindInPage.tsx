import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  CaretDownIcon,
  CaretUpIcon,
  XIcon,
} from "../../shared/design-system/icons/index";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { SearchField } from "../../shared/design-system/ui/SearchField";
import { activeModal } from "../../shared/design-system/overlayLayer";
import { FIND_LIMIT, findRanges } from "../../features/search/find-in-page";
import type { ShortcutsService } from "../../features/shortcuts/service";
import { HOST_SHORTCUT_ORDER } from "../shortcuts";
import styles from "./FindInPage.module.css";

const MATCHES = "buzz-find";
const ACTIVE = "buzz-find-active";
/** Typing waits this long; arriving messages recount after a longer pause. */
const TYPING_DELAY = 100;
const MUTATION_DELAY = 250;
/** Content that never pauses, such as a streaming reply, still recounts. */
const MUTATION_MAX_WAIT = 1000;
/** Engines without the Popover API keep the bar where its own styles put it. */
const POPOVER =
  globalThis.HTMLElement && "showPopover" in HTMLElement.prototype
    ? ("manual" as const)
    : undefined;
/** Attributes that show, hide or cover content without changing its text. */
const VISIBILITY = [
  "class",
  "style",
  "hidden",
  "inert",
  "aria-hidden",
  "aria-modal",
  "open",
];

/** The highlight registered under `name`, registering it the first time. */
function registered(highlights: HighlightRegistry, name: string) {
  let highlight = highlights.get(name);
  if (!highlight) {
    highlight = new Highlight();
    highlights.set(name, highlight);
  }
  return highlight;
}
/**
 * Older WebKit, including the system web view on macOS, repaints nothing when
 * `CSS.highlights.set()` replaces a registered highlight, so earlier matches
 * stay painted. It also never paints a range object that another highlight
 * already placed. So keep one registered highlight per name, change it in place
 * (which repaints the old ranges and the new), and give it fresh copies.
 */
const paintedScopes = new Set<HTMLElement>();
const FIND_LANDMARK = 'main, header, [role="dialog"]';

function setHighlightScopes(next: ReadonlySet<HTMLElement>) {
  for (const prev of [...paintedScopes]) {
    if (!next.has(prev)) {
      delete prev.dataset.findOnScreenScope;
      paintedScopes.delete(prev);
    }
  }
  for (const el of next) {
    if (!paintedScopes.has(el)) {
      el.dataset.findOnScreenScope = "";
      paintedScopes.add(el);
    }
  }
}
function scopesForRanges(
  root: Element,
  ranges: readonly Range[],
): Set<HTMLElement> {
  const scopes = new Set<HTMLElement>();
  if (!ranges.length) return scopes;
  if (root !== document.body) {
    scopes.add(root instanceof HTMLElement ? root : document.documentElement);
    return scopes;
  }
  for (const range of ranges) {
    if (range.collapsed) continue;
    const node = range.startContainer;
    const parent =
      node instanceof Element ? node : (node.parentElement ?? null);
    const landmark = parent?.closest<HTMLElement>(FIND_LANDMARK);
    const scope =
      landmark ?? (parent instanceof HTMLElement ? parent : document.body);
    scopes.add(scope);
  }
  return scopes;
}
function paint(
  root: Element,
  ranges: readonly Range[],
  active: number,
): (Range | undefined)[] {
  // Without the Custom Highlight API the bar still counts and scrolls.
  const highlights = globalThis.CSS?.highlights;
  if (!highlights) return [];
  // Highlight rules apply only while painting: any ::highlight rule makes
  // Chromium compute highlight styles in every style recalc. Scoping the CSS
  // rule to the matched landmark(s) avoids invalidating the sidebar and chrome.
  if (!("findOnScreen" in document.documentElement.dataset)) {
    document.documentElement.dataset.findOnScreen = "";
  }
  setHighlightScopes(scopesForRanges(root, ranges));
  const matches = registered(highlights, MATCHES);
  const current = registered(highlights, ACTIVE);
  matches.clear();
  current.clear();
  return ranges.map((range, index) => {
    // A range whose text was removed has collapsed; there's nothing to paint.
    if (range.collapsed) return undefined;
    const copy = range.cloneRange();
    (index === active ? current : matches).add(copy);
    return copy;
  });
}
function paintStep(
  ranges: readonly Range[],
  painted: (Range | undefined)[],
  previous: number,
  next: number,
) {
  const highlights = globalThis.CSS?.highlights;
  if (!highlights) return;
  if (!("findOnScreen" in document.documentElement.dataset)) {
    document.documentElement.dataset.findOnScreen = "";
  }
  if (previous === next) return;
  const matches = registered(highlights, MATCHES);
  const current = registered(highlights, ACTIVE);
  const oldActive = painted[previous];
  if (oldActive) current.delete(oldActive);
  const prevRange = ranges[previous];
  if (prevRange && !prevRange.collapsed) {
    // Fresh clone: older WebKit never paints a range moved between highlights.
    const copy = prevRange.cloneRange();
    matches.add(copy);
    painted[previous] = copy;
  } else {
    painted[previous] = undefined;
  }
  const oldMatch = painted[next];
  if (oldMatch) matches.delete(oldMatch);
  const nextRange = ranges[next];
  if (nextRange && !nextRange.collapsed) {
    const copy = nextRange.cloneRange();
    current.add(copy);
    painted[next] = copy;
  } else {
    painted[next] = undefined;
  }
}
function unpaint() {
  if ("findOnScreen" in document.documentElement.dataset) {
    delete document.documentElement.dataset.findOnScreen;
  }
  setHighlightScopes(new Set());
  globalThis.CSS?.highlights?.delete(MATCHES);
  globalThis.CSS?.highlights?.delete(ACTIVE);
}
/** The distance to move a span so it is centered, when it isn't fully inside. */
const offset = (start: number, end: number, low: number, high: number) =>
  start >= low && end <= high ? 0 : (start + end - low - high) / 2;
/**
 * Scroll each container from the match outward so the match itself is in
 * view. Centering its element instead can leave a match in a long code block
 * offscreen.
 */
function reveal(range: Range) {
  const parent = range.startContainer.parentElement;
  // jsdom lays out nothing and has no range geometry.
  if (!range.getBoundingClientRect)
    return parent?.scrollIntoView({ block: "center", inline: "nearest" });
  const scrolling = document.scrollingElement;
  let match: DOMRect | undefined;
  for (let element = parent; element; element = element.parentElement) {
    const canScrollY = element.scrollHeight > element.clientHeight;
    const canScrollX = element.scrollWidth > element.clientWidth;
    if (!canScrollY && !canScrollX) continue;
    const box =
      element === scrolling
        ? { top: 0, left: 0 }
        : element.getBoundingClientRect();
    match ??= range.getBoundingClientRect();
    let moved = false;
    if (canScrollY) {
      const top = box.top + element.clientTop;
      const dy = offset(
        match.top,
        match.bottom,
        top,
        top + element.clientHeight,
      );
      if (dy) {
        element.scrollTop += dy;
        moved = true;
      }
    }
    if (canScrollX) {
      const left = box.left + element.clientLeft;
      const dx = offset(
        match.left,
        match.right,
        left,
        left + element.clientWidth,
      );
      if (dx) {
        element.scrollLeft += dx;
        moved = true;
      }
    }
    if (moved) match = undefined;
  }
}

/**
 * Find on screen: Chrome's find bar over the rendered window. It paints with
 * the Custom Highlight API, so the DOM React and the composer own is never
 * touched. While a modal is open it searches, and sits inside, that modal.
 */
export function FindInPage({
  shortcuts,
}: {
  shortcuts?: Pick<ShortcutsService, "registerHost"> | undefined;
}) {
  const [root, setRoot] = useState<Element | null>(null);
  const [query, setQuery] = useState("");
  // The count names the query it was taken for: "No results" waits for a search.
  const [count, setCount] = useState({ active: 0, total: 0, query: "" });
  const [opened, setOpened] = useState(0);
  const bar = useRef<HTMLElement>(null);
  const input = useRef<HTMLElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const ranges = useRef<Range[]>([]);
  const painted = useRef<(Range | undefined)[]>([]);
  const active = useRef(0);
  const typing = useRef<ReturnType<typeof setTimeout>>(undefined);
  const latest = useRef({ root, query });
  latest.current = { root, query };

  const show = useCallback(
    (index: number, scroll: boolean, repaintAll = false) => {
      const list = ranges.current;
      const previous = active.current;
      active.current = list.length ? (index + list.length) % list.length : 0;
      const scope = latest.current.root ?? document.body;
      if (repaintAll || painted.current.length !== list.length) {
        painted.current = paint(scope, list, active.current);
      } else {
        paintStep(list, painted.current, previous, active.current);
      }
      setCount({
        active: active.current,
        total: list.length,
        query: latest.current.query.trim(),
      });
      const range = list[active.current];
      if (scroll && range) reveal(range);
    },
    [],
  );
  const close = useCallback(() => {
    const scope = latest.current.root;
    unpaint();
    ranges.current = [];
    painted.current = [];
    setRoot(null);
    const focus = returnFocus.current;
    returnFocus.current = null;
    // Not into the page behind a dialog that opened meanwhile.
    if (focus?.isConnected && scope?.contains(focus))
      focus.focus({ preventScroll: true });
  }, []);
  /** Recount from the DOM, keeping the active match where it was. */
  const search = useCallback(
    (scroll: boolean) => {
      const { root, query } = latest.current;
      clearTimeout(typing.current);
      typing.current = undefined;
      if (!root) return;
      if (!root.isConnected) return close();
      const previous = ranges.current[active.current];
      ranges.current = findRanges(root, query, bar.current);
      const next = previous
        ? ranges.current.findIndex(
            (range) =>
              range.compareBoundaryPoints(Range.START_TO_START, previous) >= 0,
          )
        : 0;
      show(Math.max(next, 0), scroll, true);
    },
    [close, show],
  );
  const open = useCallback(() => {
    const focused = document.activeElement;
    if (!bar.current?.contains(focused))
      returnFocus.current = focused instanceof HTMLElement ? focused : null;
    setRoot(activeModal(document) ?? document.body);
    setOpened((count) => count + 1);
  }, []);

  useEffect(
    () =>
      shortcuts?.registerHost({
        id: "find-in-page",
        title: "Find on screen",
        binding: { key: "f", mod: true, shift: true },
        order: HOST_SHORTCUT_ORDER.search + 2,
        allowInEditable: true,
        allowInModal: true,
        run: open,
      }),
    [shortcuts, open],
  );
  // A dialog's floating material contains and clips fixed descendants. The top
  // layer keeps the bar at the window's corner while it stays in the modal.
  useLayoutEffect(() => {
    const element = bar.current;
    if (!root || !POPOVER || !element) return;
    element.showPopover();
    return () => {
      if (element.isConnected) element.hidePopover();
    };
  }, [root]);
  // Each opening, including one while already open, selects the query.
  useEffect(() => {
    if (!opened) return;
    const field = input.current;
    field?.focus();
    if (field instanceof HTMLInputElement) field.select();
  }, [opened]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: each query restarts the typing pause.
  useEffect(() => {
    if (!root) return;
    typing.current = setTimeout(() => search(true), TYPING_DELAY);
    return () => clearTimeout(typing.current);
  }, [root, query, search]);
  // Messages arrive, tabs change and dialogs open underneath; keep the scope
  // and count current.
  useEffect(() => {
    if (!root) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let since = 0;
    const observer = new MutationObserver((records) => {
      if (records.every((record) => bar.current?.contains(record.target)))
        return;
      // The bar follows the top modal in and out, so it stays reachable.
      const scope = activeModal(document) ?? document.body;
      if (scope !== latest.current.root) return setRoot(scope);
      if (timer === undefined) since = Date.now();
      clearTimeout(timer);
      const wait = Math.min(
        MUTATION_DELAY,
        since + MUTATION_MAX_WAIT - Date.now(),
      );
      timer = setTimeout(() => {
        timer = undefined;
        search(false);
      }, wait);
    });
    // The body, not the root: modals open and close outside it.
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributeFilter: VISIBILITY,
    });
    return () => {
      observer.disconnect();
      clearTimeout(timer);
    };
  }, [root, search]);
  useEffect(() => unpaint, []);

  if (!root) return null;
  const total =
    count.total === FIND_LIMIT ? `${FIND_LIMIT}+` : String(count.total);
  const label =
    !query.trim() || !count.query
      ? ""
      : count.total
        ? `${count.active + 1} of ${total}`
        : "No results";
  const step = (by: number) => show(active.current + by, true);
  return createPortal(
    <search
      ref={bar}
      aria-label="Find on screen"
      className={styles.bar}
      popover={POPOVER}
      onKeyDown={(event) => {
        // Enter and Escape belong to an input method while it composes.
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)
          return;
        if (event.key === "Escape") {
          // Close only the bar, never a dialog underneath.
          event.preventDefault();
          event.stopPropagation();
          close();
        } else if (event.key === "Enter" && event.target === input.current) {
          event.preventDefault();
          // Enter before the typing pause ends finds the new text first.
          if (typing.current !== undefined) search(true);
          else step(event.shiftKey ? -1 : 1);
        }
      }}
    >
      <div className={styles.field}>
        <SearchField
          variant="capsule"
          label="Find on screen"
          placeholder="Find on screen"
          value={query}
          onValueChange={setQuery}
          inputRef={input}
          trailing={
            <span className={styles.count} role="status">
              {label}
            </span>
          }
        />
      </div>
      <IconButton
        aria-label="Previous match"
        icon={<CaretUpIcon size={16} aria-hidden="true" />}
        disabled={!count.total}
        onClick={() => step(-1)}
      />
      <IconButton
        aria-label="Next match"
        icon={<CaretDownIcon size={16} aria-hidden="true" />}
        disabled={!count.total}
        onClick={() => step(1)}
      />
      <IconButton
        aria-label="Close find on screen"
        icon={<XIcon size={16} aria-hidden="true" />}
        onClick={close}
      />
    </search>,
    root,
  );
}
