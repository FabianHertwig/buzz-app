import {
  createContext,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  type RefObject,
} from "react";
import type { RelaySession } from "../relay/session";
import type { ReadingHandle } from "../relay/unread";
import { useMessageEditScope } from "./MessageEditScope";

// Accessibility isolation, such as a modal menu, pauses reading; the same
// visit resumes once it lifts. Actual concealment also ends the visit.
const CONCEALED = '[inert], [hidden], [aria-hidden="true"]';
/**
 * Whether a pane is concealed rather than isolated: `hidden` anywhere, or
 * `inert` below the body's own children. A modal dialog inerts the body's
 * other children, which only pauses reading.
 */
function departed(element: Element) {
  for (let node: Element | null = element; node; node = node.parentElement) {
    if (node.hasAttribute("hidden")) return true;
    if (node.hasAttribute("inert") && node.parentElement !== document.body)
      return true;
  }
  return false;
}
/** Shared document attention gate for reading and row visits. */
export function readingDocumentActive() {
  return document.visibilityState === "visible" && document.hasFocus();
}

/** Wake dwell after owner-controlled positioning, even when geometry is unchanged. */
export function readingPositioned(element: HTMLElement | null) {
  element?.dispatchEvent(new Event("reading-positioned"));
}

type Reading = {
  session: RelaySession;
  channelId: string;
  latestMessageId?: string | undefined;
  /** The newest row catch-up may read through, when it is not the bottom
   * row (a channel's newest top-level post), or null when none is loaded.
   * Defaults to the bottom row. */
  catchUpMessageId?: string | null | undefined;
  /** The latest message people see: agent-only rows can follow it. While it
   * is too tall to fit, filling most of the view reads it. Defaults to the
   * bottom row. */
  publicMessageId?: string | undefined;
  /** That message, when the list shows it from its start if it is too tall to
   * fit: filling most of the view then catches up as the bottom does. */
  startMessageId?: string | undefined;
  /** Whether a row is for agents only, so nothing is left to read in it. */
  agentsOnly?: ((id: string) => boolean) | undefined;
  /** Whether a message people see is below this row but not mounted. For a list
   * that mounts only the rows near the view, where a row further down can be an
   * older message. */
  unmountedBelow?: ((id: string) => boolean) | undefined;
  /** The thread this list shows: its bottom catches up that thread, and its
   * DM reads stop before unread messages it does not show. */
  rootId?: string | undefined;
  scroller: RefObject<HTMLElement | null>;
  settled: RefObject<boolean>;
  /** True while the list shows its latest row in place of the reader's own,
   * still loading: the rows shown are read, but that bottom is not caught up. */
  restoring?: (() => boolean) | undefined;
  /** False: this list marks nothing read; its owner decides what was read, or
   * when reading may start. Turning it on schedules dwell at once. */
  enabled?: boolean | undefined;
  /** The top of content covering the rows' bottom: rows below it aren't
   * shown. */
  trailing?: (() => number | undefined) | undefined;
};
/** Rows a reader reads; membership and huddle notices are not. */
const MESSAGES =
  "[data-message-id]:not([data-membership-row], [data-huddle-row]), [data-preview-message-id]";
/** What a pause reads: catching up `through` a message, reading one `alone`, or
 * both. */
type Read = { through?: string | undefined; alone?: string | undefined };
/** One of those at the start message `start`. */
type StartRead = Read & { start: string; saving: boolean };
/** Boxes of content floating over the rows below: a row any of them overlaps
 * isn't shown. Its provider wakes dwell, with `readingPositioned`, when they
 * change. */
export const ReadingCovers = createContext<() => readonly DOMRect[]>(() => []);
/** `useReading` for an owner that renders its own `MessageEditScope`. */
export function Reading(props: Reading) {
  useReading(props);
  return null;
}
/**
 * Consumer-owned observation: focused, visible, settled rows, never virtualizer
 * overscan. Call it inside the `MessageEditScope` this message list shares with
 * its composer, so focus in that composer counts and another surface's does not.
 */
export function useReading({
  session,
  channelId,
  latestMessageId,
  catchUpMessageId,
  publicMessageId,
  startMessageId,
  agentsOnly,
  unmountedBelow,
  rootId,
  scroller,
  settled,
  restoring,
  enabled = true,
  trailing,
}: Reading) {
  const composer = useMessageEditScope()?.input;
  const covers = useContext(ReadingCovers);
  // Read at measurement time: a new latest message mutates the list, which
  // already remeasures in the next frame, so it must not restart observation.
  const latestId = useEffectEvent(() => latestMessageId);
  const catchUpId = useEffectEvent(() =>
    catchUpMessageId === null
      ? undefined
      : (catchUpMessageId ?? latestMessageId),
  );
  const publicId = useEffectEvent(() => publicMessageId ?? latestMessageId);
  const startId = useEffectEvent(() => startMessageId);
  const forAgents = useEffectEvent((id: string) => !!agentsOnly?.(id));
  const moreBelow = useEffectEvent((id: string) => !!unmountedBelow?.(id));
  // Refs, not effect events: unread attention asks whether a row is shown
  // while it renders.
  const trailingEdge = useRef(trailing);
  const covering = useRef(covers);
  useLayoutEffect(() => {
    trailingEdge.current = trailing;
    covering.current = covers;
  });
  useEffect(() => {
    if (!enabled || !scroller.current) return;
    const element: HTMLElement = scroller.current;
    let handle: ReadingHandle | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let frame: number | undefined;
    // A deferred measurement's lease, captured when its event arrived.
    let pending: ReadingHandle | undefined;
    let stopped = false;
    // This reader's stay in the conversation, across its leases: a message
    // marked unread while shown stays unread until a measurement excludes it
    // or the reader departs. Returning is a new visit.
    let visit = {};
    let visited = false;
    // Whether the visit's last completed measurement showed any row.
    let showing = false;
    // What this visit read at the start message, or is still saving. One that
    // fails is dropped, so the next pause tries it again.
    let startReads: StartRead[] = [];
    function depart() {
      if (visited) session.unread.leave(visit);
      visit = {};
      visited = showing = false;
      startReads = [];
    }
    // A thread shown in its pane is presented for the whole visit, whatever
    // its rows measure: a thread marked unread then stays so until departure.
    function present() {
      if (
        !rootId ||
        visited ||
        document.visibilityState !== "visible" ||
        departed(element)
      )
        return;
      try {
        session.unread.present(channelId, rootId, visit);
        visited = true;
      } catch {
        // Membership may disappear between commit and observation.
      }
    }
    const observing = new Set<ReadingHandle>();
    // The message list or its own composer: typing under a conversation is
    // reading it. A parent scope's composer belongs to another surface. A panel
    // that owns the list opts in whole, so opening it is enough.
    const surface = element.closest("[data-reading-surface]");
    // A tabbed thread's header is outside its content, but aria-labelledby
    // identifies its owning tab. Never borrow focus from a sibling tab.
    const focusedTab = (node: EventTarget | null) => {
      // Retained content can move panes without restarting this observation.
      const tabPanel = surface?.closest('[role="tabpanel"]');
      const label = tabPanel?.getAttribute("aria-labelledby");
      const tab = label ? document.getElementById(label) : null;
      return (
        tab?.getAttribute("role") === "tab" &&
        tab.getAttribute("aria-selected") === "true" &&
        tab.contains(node as Node | null)
      );
    };
    const focused = (node: EventTarget | null) =>
      node instanceof Node &&
      (element.contains(node) ||
        !!surface?.contains(node) ||
        focusedTab(node) ||
        // A plain channel visit also reads the side pane's visible selected
        // thread while focus stays anywhere in that channel's workspace.
        !!surface
          ?.closest("[data-panel-workspace]")
          ?.closest("[data-reading-thread]")
          ?.contains(node) ||
        !!composer?.current?.contains(node));
    // Everything but geometry, so an event can check it without a layout.
    const ready = () =>
      !stopped &&
      element.isConnected &&
      !element.closest(CONCEALED) &&
      settled.current &&
      readingDocumentActive() &&
      focused(document.activeElement);
    const active = () => ready() && element.getClientRects().length > 0;
    function cancel() {
      if (timer) clearTimeout(timer);
      timer = undefined;
      handle?.dispose();
      handle = undefined;
    }
    function unqueue() {
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
      pending?.dispose();
      pending = undefined;
    }
    function stop() {
      unqueue();
      cancel();
      for (const observed of observing) observed.dispose();
      observing.clear();
    }
    // Within a pixel: scroll offsets snap to whole pixels but rows sit at
    // fractional ones, so an exact reveal can leave its row a sliver past an edge.
    function shown(
      row: HTMLElement,
      viewport: DOMRect,
      covers = covering.current(),
    ) {
      const bounds = row.getBoundingClientRect();
      return (
        !covered(bounds, covers) &&
        readable(row) &&
        bounds.height > 0 &&
        bounds.width > 0 &&
        bounds.top >= Math.max(viewport.top, 0) - 1 &&
        bounds.bottom <=
          Math.min(shownBottom(viewport), window.innerHeight) + 1 &&
        bounds.left >= Math.max(viewport.left, 0) - 1 &&
        bounds.right <= Math.min(viewport.right, window.innerWidth) + 1
      );
    }
    /** Whether a person reads the row: not activity, and not out of sight. */
    function readable(row: HTMLElement) {
      return (
        // A membership note is never unread; the conversion line is a
        // person's message drawn as one, and is.
        (row.dataset.membershipRow === undefined ||
          row.dataset.conversionRow !== undefined) &&
        row.dataset.huddleRow === undefined &&
        // A held root keeps its box but is out of sight.
        !row.closest("[data-held-root]")
      );
    }
    // Overlapping by more than a pixel, like the edges above.
    function covered(bounds: DOMRect, covers: readonly DOMRect[]) {
      return covers.some(
        (box) =>
          box.left < bounds.right - 1 &&
          box.right > bounds.left + 1 &&
          box.top < bounds.bottom - 1 &&
          box.bottom > bounds.top + 1,
      );
    }
    function shownBottom(viewport: DOMRect) {
      return Math.min(
        viewport.bottom,
        trailingEdge.current?.() ?? viewport.bottom,
      );
    }
    /** The rows that can be in view: a thread's, found by binary search, since
     * many replies can be mounted; otherwise every mounted row. */
    function* candidates(viewport: DOMRect) {
      const list = element.querySelector<HTMLOListElement>(
        ":scope > [data-thread-rows] > ol",
      );
      if (!list || list.getBoundingClientRect().height <= 0) {
        yield* element.querySelectorAll<HTMLElement>("[data-message-id]");
        return;
      }
      for (const child of list.parentElement?.children ?? []) {
        if (child === list) break;
        if (child instanceof HTMLElement && child.dataset.messageId)
          yield child;
        else yield* child.querySelectorAll<HTMLElement>("[data-message-id]");
      }
      const children = list.children;
      let lo = 0;
      let hi = children.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        const item = children[mid];
        if (item && item.getBoundingClientRect().bottom > viewport.top - 1)
          hi = mid;
        else lo = mid + 1;
      }
      const bottomEdge = shownBottom(viewport) + 1;
      for (let i = lo; i < children.length; i++) {
        const item = children[i];
        if (!item || item.getBoundingClientRect().top >= bottomEdge) break;
        yield* item.querySelectorAll<HTMLElement>("[data-message-id]");
      }
    }
    /** The rows in full view, and apart from them a row too tall to fit that
     * fills most of the view: it is viewed there too, and read there only if
     * it is the latest message people see. */
    function measure() {
      const viewport = element.getBoundingClientRect();
      const covers = covering.current();
      const ids: string[] = [];
      let tall: HTMLElement | undefined;
      for (const row of candidates(viewport)) {
        const id = row.dataset.messageId;
        if (!id) continue;
        if (fills(row, viewport, covers)) tall = row;
        else if (ids.length < 127 && shown(row, viewport, covers)) ids.push(id);
      }
      const tallId = tall?.dataset.messageId;
      return {
        ids,
        viewed: tallId ? [...ids, tallId] : ids,
        filling: tallId === publicId() ? tall : undefined,
      };
    }
    function fills(
      row: HTMLElement,
      viewport: DOMRect,
      covers: readonly DOMRect[],
    ) {
      const bounds = row.getBoundingClientRect();
      const top = Math.max(viewport.top, 0);
      const bottom = Math.min(shownBottom(viewport), window.innerHeight);
      return (
        !covered(bounds, covers) &&
        readable(row) &&
        bounds.height > bottom - top &&
        Math.min(bounds.bottom, bottom) - Math.max(bounds.top, top) >
          element.clientHeight / 2 &&
        bounds.width > 0 &&
        bounds.left >= Math.max(viewport.left, 0) &&
        bounds.right <= Math.min(viewport.right, window.innerWidth)
      );
    }
    /** Whether nothing a person reads follows the row. */
    function endsList(row: HTMLElement) {
      if (moreBelow(row.dataset.messageId ?? "")) return false;
      const forPeople = (next: Element) =>
        next instanceof HTMLElement &&
        !forAgents(
          next.dataset.messageId ?? next.dataset.previewMessageId ?? "",
        );
      for (
        let node: Element | null = row;
        node && node !== element;
        node = node.parentElement
      )
        for (
          let next = node.nextElementSibling;
          next;
          next = next.nextElementSibling
        )
          if (
            (next.matches(MESSAGES) && forPeople(next)) ||
            [...next.querySelectorAll(MESSAGES)].some(forPeople)
          )
            return false;
      return true;
    }
    /** How filling the view reads a row. Ending the list, it catches up as the
     * bottom does. A thread nests replies under their parents, so older ones
     * can follow it unseen: it is then read alone, which a DM cannot do, since
     * any read there covers earlier messages. A channel's catch-up never reads
     * an "Also send to channel" reply, so a channel's row is read alone too. */
    function fillingRead(row: HTMLElement): Read | undefined {
      const id = row.dataset.messageId;
      const through = endsList(row) ? catchUpId() : undefined;
      if (through && (rootId || through === id)) return { through };
      const dm = session.channels
        .list()
        .channels.some(
          (channel) => channel.id === channelId && channel.channelType === "dm",
        );
      if (!dm) return { through, alone: id };
      return through ? { through } : undefined;
    }
    // Viewing evidence. A measured view answers for the rows it measured.
    // While a measurement waits for its frame, the last measurement is stale,
    // so any row of this list is checked only when a consumer asks: a frame
    // that has not run yet must not hide a row that is in view, newly or still,
    // or report one that has scrolled away.
    const viewing = (id: string, measured: boolean) => {
      if (!active()) return false;
      if (frame === undefined) return measured;
      const row = [
        ...element.querySelectorAll<HTMLElement>("[data-message-id]"),
      ].find((row) => row.dataset.messageId === id);
      if (!row) return false;
      const viewport = element.getBoundingClientRect();
      return shown(row, viewport) || fills(row, viewport, covering.current());
    };
    function bottomId() {
      const latest = latestId();
      if (
        !latest ||
        element.scrollHeight - element.clientHeight - element.scrollTop > 1
      )
        return;
      const viewport = element.getBoundingClientRect();
      // A folded preview that shows the latest message stands in for its row
      // here only: what it folds is not observed as individually read.
      const row = [
        ...element.querySelectorAll<HTMLElement>(
          "[data-message-id], [data-preview-message-id]",
        ),
      ].find(
        (row) =>
          (row.dataset.messageId ?? row.dataset.previewMessageId) === latest,
      );
      const bounds = row?.getBoundingClientRect();
      return bounds &&
        !covered(bounds, covering.current()) &&
        bounds.height > 0 &&
        bounds.width > 0 &&
        bounds.bottom > Math.max(viewport.top, 0) &&
        bounds.bottom <= Math.min(shownBottom(viewport), window.innerHeight) &&
        bounds.left >= Math.max(viewport.left, 0) &&
        bounds.right <= Math.min(viewport.right, window.innerWidth)
        ? latest
        : undefined;
    }
    /** The part of a read at the start message this visit has not done, so
     * pausing there again saves nothing twice. Part way down, one catch-up is
     * enough: another would end an unread mark made since. The end always
     * catches up: this device may not know of a mark made on another, and the
     * relay skips a read it already has. */
    function remaining(read: Read, atBottom: boolean): Read | undefined {
      const done = startReads.filter(({ start }) => start === startId());
      const through =
        !atBottom && done.some((prior) => prior.through)
          ? undefined
          : read.through;
      const alone = done.some(
        (prior) =>
          prior.alone === read.alone ||
          prior.through === read.alone ||
          // A thread's catch-up goes through its newest reply, so it covers
          // any reply read alone.
          (rootId && prior.through),
      )
        ? undefined
        : read.alone;
      return through || alone ? { through, alone } : undefined;
    }
    /** Records a read at the start message as saving. Call the result once it
     * ends: it stays only if it was saved, in place of an earlier same one. */
    function record(read: Read) {
      const start = startId();
      if (!start) return;
      const entry = { ...read, start, saving: true };
      startReads = [
        ...startReads.filter((prior) => prior.start === start),
        entry,
      ];
      return (saved: boolean) => {
        // A visit that has ended keeps nothing.
        if (!startReads.includes(entry)) return;
        entry.saving = false;
        const same = (prior: StartRead) =>
          prior.through === read.through && prior.alone === read.alone;
        // Saved, it replaces an earlier settled same read; failed, only it goes.
        startReads = startReads.filter((prior) =>
          prior === entry ? saved : !saved || prior.saving || !same(prior),
        );
      };
    }
    // A discrete action (focus, pointer, key, visibility, settling) starts
    // dwell at once. Scroll, list mutations and resizes arrive many times per
    // frame: each cancels dwell at once but measures rows only in the next
    // frame, rather than forcing a fresh layout of every row per event. Until
    // then the deferred lease answers for visibility on demand (`viewing`).
    function schedule() {
      unqueue();
      begin();
    }
    function reflow() {
      cancel();
      pending?.dispose();
      pending = undefined;
      if (!ready()) return;
      // The lease is the intent fence, so take it when the event happens: a
      // manual unread before the frame must invalidate this measurement.
      pending = acquire();
      if (!pending) return;
      try {
        pending.view([], viewing);
      } catch {
        unqueue();
        return;
      }
      frame ??= requestAnimationFrame(() => {
        frame = undefined;
        const lease = pending;
        pending = undefined;
        // No lease at event time means no reading intent to measure.
        if (lease) begin(lease);
      });
    }
    function acquire() {
      try {
        const lease = session.unread.reading(channelId, rootId, visit);
        visited = true;
        return lease;
      } catch {
        return undefined; // Membership may disappear between commit and observation.
      }
    }
    // Capture the lease BEFORE dwell: a newer manual action invalidates it.
    // A deferred measurement brings the lease its event captured.
    function begin(lease?: ReadingHandle) {
      cancel();
      if (!active()) {
        lease?.dispose();
        return;
      }
      const { ids, viewed, filling } = measure();
      const bottom = bottomId();
      if (!viewed.length && !bottom) {
        // A completed measurement that shows no row, unlike a handoff's.
        const empty = lease ?? (showing ? acquire() : undefined);
        try {
          empty?.view([], viewing);
          showing = false;
        } finally {
          empty?.dispose();
        }
        return;
      }
      handle = lease ?? acquire();
      if (!handle) return;
      try {
        handle.view(viewed, viewing);
        showing = !!viewed.length;
      } catch {
        cancel();
        return;
      }
      timer = setTimeout(() => {
        timer = undefined;
        if (!active()) {
          cancel();
          return;
        }
        const now = measure();
        const visible = new Set(now.ids);
        // A row appearing only at the end of the interval has not had a dwell.
        const remained = ids.filter((id) => visible.has(id));
        const placed = !restoring?.();
        const atBottom = placed && !!bottom && bottom === bottomId();
        const filled =
          placed &&
          filling &&
          now.filling &&
          filling.dataset.messageId === now.filling.dataset.messageId
            ? now.filling
            : undefined;
        // Part way down, only the start message is read by filling the view.
        const byFilling =
          filled && (atBottom || filled.dataset.messageId === startId())
            ? fillingRead(filled)
            : undefined;
        // A thread's end reads every reply, this one too.
        const reached: Read | undefined = atBottom
          ? {
              through: catchUpId(),
              alone: rootId ? undefined : byFilling?.alone,
            }
          : byFilling;
        const reading = reached && remaining(reached, atBottom);
        if (
          (remained.length || reading) &&
          session.unread.sync().capability === "frontier-sync" &&
          handle
        ) {
          // Dwell is already earned. Detach this lease so active-surface reflow
          // can schedule the next interval without revoking queued durability.
          const observed = handle;
          handle = undefined;
          observing.add(observed);
          // Viewing belongs only to the current handle: the write lease keeps
          // its read intent but stops reporting rows that may scroll away.
          // A view-only lease keeps that evidence until the next cancellation.
          observed.view([], () => false);
          try {
            handle = session.unread.reading(channelId, rootId, visit);
            handle.view(now.viewed, viewing);
            showing = !!now.viewed.length;
          } catch {
            handle = undefined;
          }
          const { through, alone } = reading ?? {};
          const endThrough = through && record({ through });
          const endAlone = alone && record({ alone });
          void (async () => {
            let caught = false;
            let seen: readonly string[] | undefined;
            try {
              if (through)
                caught = (await observed.catchUp(through, rootId)) !== false;
              seen = await observed.observe(
                alone ? [...remained, alone] : remained,
              );
            } finally {
              if (endThrough) endThrough(caught);
              if (endAlone) endAlone(!!seen?.includes(alone));
            }
          })()
            .catch(() => {})
            .finally(() => {
              if (observing.delete(observed)) observed.dispose();
            });
        }
      }, 300);
    }
    for (const event of ["pointerdown", "keydown", "reading-positioned"])
      element.addEventListener(event, schedule);
    element.addEventListener("scroll", reflow);
    const focus = (event: FocusEvent) =>
      focused(event.type === "focusin" ? event.target : event.relatedTarget)
        ? schedule()
        : stop();
    document.addEventListener("focusin", focus);
    document.addEventListener("focusout", focus);
    window.addEventListener("blur", stop);
    window.addEventListener("focus", schedule);
    const visibility = () => {
      if (document.visibilityState === "visible") {
        present();
        return schedule();
      }
      stop();
      depart();
    };
    document.addEventListener("visibilitychange", visibility);
    // Pane transforms can bring unchanged rows into view without a resize.
    const motion = (event: Event) => {
      if (event.target instanceof Element && event.target.contains(element))
        schedule();
    };
    document.addEventListener("transitionend", motion);
    document.addEventListener("animationend", motion);
    const mutation = new MutationObserver(reflow);
    mutation.observe(element, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    // A retained pane concealed by an ancestor, even with no transition or
    // focus change, is a departure; layout, focus and blur are not.
    let concealed = !!element.closest(CONCEALED);
    let gone = departed(element);
    const concealment = new MutationObserver((records) => {
      if (
        !records.some(
          (record) =>
            record.target instanceof Element && record.target.contains(element),
        )
      )
        return;
      const now = !!element.closest(CONCEALED);
      const leaving = departed(element);
      if (leaving && !gone) depart();
      if (!leaving && gone) present();
      gone = leaving;
      if (now === concealed) return;
      concealed = now;
      if (!now) return schedule();
      stop();
    });
    concealment.observe(document.documentElement, {
      attributes: true,
      subtree: true,
      attributeFilter: ["inert", "hidden", "aria-hidden"],
    });
    const resize = new ResizeObserver(reflow);
    resize.observe(element);
    present();
    schedule();
    return () => {
      stopped = true;
      stop();
      depart();
      document.removeEventListener("transitionend", motion);
      document.removeEventListener("animationend", motion);
      mutation.disconnect();
      concealment.disconnect();
      resize.disconnect();
      for (const event of ["pointerdown", "keydown", "reading-positioned"])
        element.removeEventListener(event, schedule);
      element.removeEventListener("scroll", reflow);
      document.removeEventListener("focusin", focus);
      document.removeEventListener("focusout", focus);
      window.removeEventListener("blur", stop);
      window.removeEventListener("focus", schedule);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [
    session,
    channelId,
    rootId,
    scroller,
    settled,
    restoring,
    composer,
    enabled,
  ]);
}
