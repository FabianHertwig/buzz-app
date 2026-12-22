import {
  type BrowserHoldCollector,
  createBrowserHoldCollector,
  type PortalFocusHold,
  watchThreadMotion,
} from "./browser-state";
import { computeMountedIndices, type ThreadGeometry } from "./geometry";
import {
  captureLandmark,
  findLandmark,
  intersectsViewport,
  landmarkOffset,
  messageElement,
  ownerElement,
  scrollCover,
  type Landmark,
} from "./landmark";
import {
  watchThreadMeasurements,
  type ThreadMeasurements,
} from "./measurements";
import {
  nearShiftEdge,
  solveScrollTransition,
  type ScrollTransitionResult,
  type UnreadLineGeometry,
} from "./solve";
import type {
  MountedThreadRow,
  ThreadLayoutModel,
  ThreadPlaceAnchor,
  ThreadScrollMode,
  ThreadVirtualFrame,
} from "./types";
import { macWebKit } from "../mac-webkit";
import { correctScrollTop } from "../scroll-correction";
import { glideTarget } from "../wheel-smoothing";

export type ThreadScrollControllerOptions = {
  layout: ThreadGeometry;
  beforePaint?: ((fn: () => void) => void) | undefined;
  /** Called on explicit navigation writes only (never on anchor corrections). */
  onNavigate?: (() => void) | undefined;
  /** Returns an auto-opened latest Details row if one is active; drops following if taller than pane. */
  tallLatest?: ((pane: HTMLElement) => HTMLElement | undefined) | undefined;
  /** Single landed signal driving both reveal (`data-positioning`) and read-marking. */
  onLanded?: (() => void) | undefined;
  /** Optional callback after a ResizeObserver delivery reconciles geometry. */
  onResize?: (() => void) | undefined;
};

export type ThreadCommitOptions = Readonly<{
  destinationOwnerId?: string | undefined;
  positioning?: boolean | undefined;
  /** Bypass per-frame coalescing (e.g. while positioning an own send). */
  immediate?: boolean | undefined;
}>;

const EMPTY_FRAME: ThreadVirtualFrame = {
  rows: [],
  height: 0,
  shift: 0,
  mode: "positioning",
  showJump: false,
  unlaidOut: false,
};

const EMPTY_PINS: ReadonlySet<string> = new Set();
const NEAR_BOTTOM_PX = 80;
const identity = (fn: () => void) => fn();

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
}

/**
 * Layer 2 single-owner scroll controller for `ThreadPanel`.
 * Owns scroll modes, reading anchors, deferred `scrollShift`, mounted row
 * windowing, and browser interaction holds.
 */
export class ThreadScrollController {
  mode: ThreadScrollMode = "positioning";
  // A native thumb's last move can arrive after pointerup. Keep the source
  // until motion settles or another gesture takes over.
  private activeInput: "relative" | "scrollbar" | "jump" | undefined;
  intentGen = 0;
  scrollShift = 0;
  visible = false;

  private readonly layout: ThreadGeometry;
  private readonly beforePaint: (fn: () => void) => void;
  private readonly onNavigate: (() => void) | undefined;
  private readonly tallLatest:
    | ((pane: HTMLElement) => HTMLElement | undefined)
    | undefined;
  private readonly onLanded: (() => void) | undefined;
  private readonly onResize: (() => void) | undefined;

  private frame: ThreadVirtualFrame = EMPTY_FRAME;
  private listeners = new Set<() => void>();
  private pane: HTMLElement | undefined;
  private rowsContainer: HTMLElement | undefined;
  private list: HTMLElement | undefined;
  private endElement: HTMLElement | null = null;

  private measurements: ThreadMeasurements | undefined;
  private browserHolds: BrowserHoldCollector | undefined;
  private motion: ReturnType<typeof watchThreadMotion> | undefined;

  private nodes = new Map<string, HTMLElement>();
  private model: ThreadLayoutModel | undefined;
  private applied: ThreadLayoutModel | undefined;
  private pins: ReadonlySet<string> = EMPTY_PINS;
  private commitOptions: ThreadCommitOptions | undefined;
  private positioningTargetId: string | undefined;

  private ledger = { physical: 0, maxScroll: 0 };
  private anchor: Landmark | undefined;
  private remounted: Landmark | undefined;
  private origin = 0;
  private tailHeight = 0;
  private followGap = 0;
  private appliedHeight = 0;
  private holdSheetHeight = false;
  private flushOnPublish = false;
  private dragDeferredGeometry = false;
  private wasActive = false;
  private hadLayout = false;
  private dirty = false;
  private pendingCommit = false;
  private pendingCommitFrame = 0;
  private publishFrame = 0;
  private inTask = false;
  private unreadSettling = false;
  private _positioned = false;
  private _landed = false;

  constructor(options: ThreadScrollControllerOptions) {
    this.layout = options.layout;
    this.beforePaint = options.beforePaint ?? identity;
    this.onNavigate = options.onNavigate;
    this.tallLatest = options.tallLatest;
    this.onLanded = options.onLanded;
    this.onResize = options.onResize;
  }

  getSnapshot = (): ThreadVirtualFrame => this.frame;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  get following(): boolean {
    return this.mode === "following";
  }

  get positioned(): boolean {
    return this._positioned;
  }

  get landed(): boolean {
    return this._landed;
  }

  get naturalScrollTop(): number {
    return this.legal() + this.scrollShift;
  }

  get naturalMaxScroll(): number {
    return this.max() + this.scrollShift;
  }

  attach(
    pane: HTMLElement,
    rowsContainer: HTMLElement,
    list: HTMLElement,
    endElement: HTMLElement | null,
  ): () => void {
    this.pane = pane;
    this.rowsContainer = rowsContainer;
    this.list = list;
    this.endElement = endElement;

    const events = new AbortController();
    const { signal } = events;

    pane.addEventListener("scroll", this.onScroll, { signal, passive: true });

    this.browserHolds = createBrowserHoldCollector(
      pane,
      list,
      () => this.publish(),
      signal,
    );

    let contentResizeRaf = 0;
    let remeasureSheet = false;
    this.motion = watchThreadMotion(
      pane,
      this.onReaderInput,
      (generation) => {
        if (generation !== this.intentGen) return;
        this.activeInput = undefined;
        const needsReconcile =
          this.scrollShift !== 0 ||
          this.dragDeferredGeometry ||
          this.mode !== "following";
        this.flushShift();
        if (needsReconcile) {
          this.reconcile();
        } else {
          this.publish();
        }
      },
      signal,
    );

    this.measurements = watchThreadMeasurements(
      pane,
      rowsContainer,
      list,
      endElement,
      this.nodes,
      (entries) => {
        // In a content-sized inline sheet ([data-height="content"]), mutating
        // list.style.height synchronously during a descendant row's
        // ResizeObserver delivery changes the height of shallower observed
        // ancestors (the pane and ComposerSheet surface), causing WebKit to
        // emit "ResizeObserver loop completed with undelivered notifications".
        if (
          !this.isUnlaidOut() &&
          pane.closest('[data-height="content"]') !== null
        ) {
          if (!contentResizeRaf) {
            contentResizeRaf = requestAnimationFrame(() => {
              contentResizeRaf = 0;
              if (signal.aborted || !this.pane) return;
              const all = remeasureSheet;
              remeasureSheet = false;
              this.reconcileBeforePaint(all ? [] : undefined);
              this.onResize?.();
            });
          }
          if (!this.measurements?.delivering) {
            // A sibling mutation requests a full live pass at the frame.
            remeasureSheet = true;
            return;
          }
          // Keep absolute row tops current without resizing observed ancestors.
          this.holdSheetHeight = true;
          try {
            this.reconcileBeforePaint(entries);
          } finally {
            this.holdSheetHeight = false;
          }
          return;
        }
        this.reconcileBeforePaint(entries);
        this.onResize?.();
      },
      signal,
    );
    this.measurements.sync();

    if (this.model) {
      this.dirty = true;
      this.commit(this.model, this.pins, this.wasActive, this.commitOptions);
    }

    return () => {
      this.intentGen++;
      this.cancelPendingCommit();
      cancelAnimationFrame(this.publishFrame);
      this.publishFrame = 0;
      cancelAnimationFrame(contentResizeRaf);
      contentResizeRaf = 0;
      events.abort();
      this.activeInput = undefined;
      this.visible = false;
      this.appliedHeight = 0;
      this.holdSheetHeight = false;
      this.flushOnPublish = false;
      this.followGap = 0;
      this.tailHeight = 0;
      this.dragDeferredGeometry = false;
      this.pane = undefined;
      this.rowsContainer = undefined;
      this.list = undefined;
      this.endElement = null;
      this.measurements = undefined;
      this.browserHolds = undefined;
      this.motion = undefined;
    };
  }

  commit(
    model: ThreadLayoutModel,
    pins: ReadonlySet<string>,
    active: boolean,
    options?: ThreadCommitOptions,
  ): void {
    // A covered tab is skipped by browser layout (content-visibility), and any
    // geometry read here lays out its whole thread again on every live reply.
    // Its reading place is saved from when it was last shown, and showing it
    // again restores that place first, so a settled covered reader waits.
    if (
      !active &&
      this._positioned &&
      this._landed &&
      !options?.positioning &&
      !options?.destinationOwnerId &&
      this.pane?.closest("[data-covered]:not([data-leaving])")
    ) {
      this.cancelPendingCommit();
      this.model = model;
      this.pins = pins;
      this.wasActive = active;
      this.commitOptions = options;
      this.visible = false;
      this.dirty = true;
      return;
    }

    const modelChanged = model !== this.applied;
    const pinsChanged = !setsEqual(pins, this.pins);
    const reshown = active && !this.wasActive;
    const activeChanged = active !== this.wasActive;
    const optionsChanged =
      options?.destinationOwnerId !== this.commitOptions?.destinationOwnerId ||
      options?.positioning !== this.commitOptions?.positioning;

    this.model = model;
    this.pins = pins;
    this.wasActive = active;
    this.commitOptions = options;

    const synced = this.measurements?.sync();
    const added = synced?.added;
    const extrasChanged = !!synced?.extrasChanged;
    const hasAdded = !this.isUnlaidOut() && !!added && added.size > 0;

    // Idempotent zero-scrollHeight-read fast path when nothing changed.
    if (
      this.visible &&
      !modelChanged &&
      !pinsChanged &&
      !reshown &&
      !activeChanged &&
      !optionsChanged &&
      !hasAdded &&
      !extrasChanged &&
      !this.dirty &&
      !this.pendingCommit
    ) {
      return;
    }

    const wasDirty = this.dirty;
    const prepended =
      !!this.applied?.items.length &&
      model.items[0]?.id !== this.applied.items[0]?.id;
    // Live replies can commit several times in one frame, each from its own
    // task. Coalesce a settled reader's commits to one animation frame before
    // paint; prepends, follow-up commits in the same task (such as measuring
    // newly mounted rows), and explicit navigation/own-send commits still run
    // at once.
    if (
      !this.inTask &&
      this._positioned &&
      this._landed &&
      this.visible &&
      !reshown &&
      !activeChanged &&
      !optionsChanged &&
      !options?.positioning &&
      !options?.destinationOwnerId &&
      !options?.immediate &&
      !prepended &&
      !pinsChanged &&
      !hasAdded &&
      !extrasChanged &&
      !wasDirty &&
      !this.measurements?.delivering &&
      typeof requestAnimationFrame === "function"
    ) {
      this.pendingCommit = true;
      if (!this.pendingCommitFrame) {
        this.pendingCommitFrame = requestAnimationFrame(() => {
          this.pendingCommitFrame = 0;
          this.flushPending(true);
        });
      }
      return;
    }

    this.cancelPendingCommit();
    this.dirty = false;

    if (
      !modelChanged &&
      !reshown &&
      !activeChanged &&
      !optionsChanged &&
      !hasAdded &&
      !extrasChanged &&
      !wasDirty &&
      pinsChanged
    ) {
      this.publish();
      return;
    }

    if (
      !this.measurements?.delivering ||
      modelChanged ||
      reshown ||
      hasAdded ||
      extrasChanged ||
      pinsChanged ||
      optionsChanged ||
      wasDirty
    ) {
      this.reconcile(undefined, reshown, added);
    }
  }

  /**
   * Flush any live commits waiting for the next animation frame so reader
   * input, keyboard selection, or imperative navigation acts on the latest
   * settled layout.
   */
  flushPending = (sync = true): void => {
    if (!this.pendingCommit) return;
    this.cancelPendingCommit();
    if (!this.pane || !this.visible) {
      this.dirty = true;
      return;
    }
    this.enterTask();
    const run = () => {
      const synced = this.measurements?.sync();
      this.reconcile(undefined, false, synced?.added);
    };
    if (sync) {
      this.beforePaint(run);
    } else {
      run();
    }
  };

  /**
   * Tracks focus that moved into a React portal owned by this thread's tree
   * (such as a row overflow or context menu carrying `[data-message-id]`).
   */
  setPortalFocus = (focus: PortalFocusHold | undefined): void => {
    this.browserHolds?.setPortalFocus(focus);
  };

  ownerNode(id: string): HTMLElement | undefined {
    return this.nodes.get(this.model?.ownerOf.get(id) ?? id);
  }

  nearBottom(): boolean {
    return this.effectiveRemaining() < NEAR_BOTTOM_PX;
  }

  setPositioned(value: boolean): void {
    this._positioned = value;
    if (!value) {
      this._landed = false;
      this.mode = "positioning";
    } else if (this.mode === "positioning") {
      this.mode = "reading";
      this.positioningTargetId = undefined;
    }
    this.publish();
  }

  markLanded(): void {
    if (this._landed && this._positioned && this.mode !== "positioning") {
      return;
    }
    this._positioned = true;
    this.layout.freezeCalibration();
    if (this.mode === "positioning") {
      this.mode = "reading";
      this.positioningTargetId = undefined;
    }
    if (!this._landed) {
      this._landed = true;
      this.onLanded?.();
    }
    this.publish();
  }

  followLatest = (): void => {
    this.enterFollowing(true);
  };

  /**
   * Re-pins a thread that was already following at the bottom without raising
   * navigation intent (e.g., when a reply-hold release remounts the composer).
   */
  repinBottom = (): void => {
    this.enterFollowing(false);
  };

  jumpToLatest = (): void => {
    this.flushPending(true);
    const el = this.pane;
    if (!el || !this.shown()) return;
    el.focus({ preventScroll: true });
    this.enterFollowing(true);
  };

  /**
   * Single-shot unmounted jump: positions `scrollTop` at the unit's estimated
   * offset and publishes immediately so the unit mounts on the next commit
   * (without adding any placement hold). Returns `true` if known in layout.
   */
  scrollToOwner(
    ownerId: string,
    desiredTop = 0,
    leavePositioning = false,
  ): boolean {
    this.flushPending(false);
    const resolvedId = this.model?.ownerOf.get(ownerId) ?? ownerId;
    const idx = this.layout.indexOf(resolvedId);
    if (idx === undefined) return false;
    const el = this.pane;
    if (!el || !this.shown()) return true;
    const existing = this.nodes.get(resolvedId);
    if (existing && !leavePositioning && intersectsViewport(el, existing)) {
      return true;
    }

    this.onNavigate?.();
    const keepPositioning = !leavePositioning && this.mode === "positioning";
    this.navigate(keepPositioning ? "positioning" : "reading");
    const target = Math.max(
      0,
      this.origin + this.layout.start(idx) - desiredTop,
    );
    this.writeScroll("instant", target);
    this.positioningTargetId = keepPositioning ? resolvedId : undefined;
    this.publish();
    return true;
  }

  placeUnreadLine(lineElement: HTMLElement): void {
    this.flushPending(false);
    const el = this.pane;
    if (!el || !this.shown()) return;
    this.onNavigate?.();
    this.navigate("reading");
    this._positioned = true;

    const cover = scrollCover(el, lineElement);
    const target = el.scrollTop + landmarkOffset(el, lineElement, true) - cover;
    this.writeScroll("instant", target);

    const atEnd = this.max() - this.legal() < 1;
    const ownerId = ownerElement(lineElement)?.dataset.owner;
    const measuredToEnd = this.isMeasuredToEnd(ownerId);
    if (atEnd && measuredToEnd) {
      this.mode = "following";
      this.followGap = 0;
      this.unreadSettling = false;
    } else {
      this.mode = "reading";
      this.unreadSettling = !measuredToEnd;
    }

    this.capture(lineElement, true);
    if (this.anchor) this.anchor.top = cover;
    this.publish();

    if (!measuredToEnd && !this.isUnlaidOut()) {
      const intent = this.intentGen;
      requestAnimationFrame(() => {
        if (intent === this.intentGen) this.reconcile();
      });
    }
  }

  placeRow(
    messageId: string,
    desiredTop: number,
  ): "placed" | "pending" | "unloaded" {
    this.flushPending(false);
    const el = this.pane;
    if (!el) return "unloaded";
    const row = messageElement(el, messageId);
    if (row) {
      this.onNavigate?.();
      this.navigate("reading");
      this._positioned = true;
      const height = row.getBoundingClientRect().height;
      const shown = height > 0 && desiredTop + height <= 0 ? 0 : desiredTop;
      const target = el.scrollTop + landmarkOffset(el, row, false) - shown;
      this.writeScroll("instant", target);
      this.capture(row, false);
      if (this.anchor && target >= 0 && target <= this.max()) {
        this.anchor.top += this.legal() - target;
      }
      this.publish();
      return "placed";
    }
    const owner = this.model?.ownerOf.get(messageId);
    if (owner !== undefined && this.layout.indexOf(owner) !== undefined) {
      this.scrollToOwner(owner, desiredTop);
      return "pending";
    }
    return "unloaded";
  }

  adoptSelection(row: HTMLElement): void {
    this.flushPending(true);
    if (!this.pane) return;
    this.onNavigate?.();
    // Arrow keys scroll the row into view before the scroll event arrives.
    // Measure that movement before navigation settles any deferred shift.
    const moved = this.takeMovement();
    this.navigate(this.following ? "following" : "reading");
    this._positioned = true;
    this.layout.freezeCalibration();
    this.followMovement(moved, this.effectiveRemaining());
    this.capture(row);
    // The next key needs the selected row's neighbors mounted immediately.
    this.beforePaint(() => this.publish(true));
  }

  adoptNativeScroll(anchorRow?: HTMLElement): void {
    this.flushPending(false);
    const el = this.pane;
    if (!el) return;
    this.onNavigate?.();
    this.intentGen++;
    this.flushShift();
    this.activeInput = undefined;
    this.dragDeferredGeometry = false;
    this.unreadSettling = false;
    this.positioningTargetId = undefined;
    this.remounted = undefined;
    this._positioned = true;
    this.layout.freezeCalibration();
    this.ledger = { physical: el.scrollTop, maxScroll: this.max() };
    if (
      this.mode === "positioning" ||
      (this.mode === "following" && this.effectiveRemaining() >= NEAR_BOTTOM_PX)
    ) {
      this.mode = "reading";
      this.followGap = 0;
    } else if (this.mode === "following") {
      this.followGap = Math.max(0, this.max() - this.legal());
    }
    this.capture(anchorRow, false);
    this.publish();
  }

  onScroll = (): void => {
    this.flushPending(true);
    const el = this.pane;
    if (!el || !this.shown()) return;
    // The thumb can reach space left by a shrinking tail before pointerup.
    // Release that height before picking rows for the viewport.
    if (this.dragDeferredGeometry) this.applyHeight();
    const movement = this.classify();
    // A fling can reach the old physical top while a whole older page is
    // deferred. Even a large wheel step must keep the page offset.
    if (
      !this.activeInput ||
      this.mode === "positioning" ||
      this.nearShiftEdge()
    ) {
      this.flushShift();
    }
    if (movement) {
      this.remounted = undefined;
      this.capture();
    }
    this.publish();
  };

  // Expose the full range before a jump key. Writing directly leaves the
  // scrollbar available for WebKit to perform its native key action.
  prepareAbsoluteScroll(): void {
    if (!this.visible) return;
    this.beginInput();
    this.activeInput = "jump";
    this.flushPending(true);
    if (!this.scrollShift && !this.dragDeferredGeometry) return;
    this.flushShift("instant");
    if (this.dragDeferredGeometry) this.applyHeight(true);
    this.publish();
  }

  // A smaller step replaces a jump that has not settled.
  endJump(): void {
    if (this.activeInput === "jump") this.activeInput = "relative";
  }

  onReaderInput = (source?: "scrollbar" | "relative"): void => {
    this.flushPending(true);
    if (!this.visible) return;
    this.beginInput();
    if (source) this.activeInput = source;
    const pane = this.pane;
    const glide = pane ? glideTarget(pane) : undefined;
    if (
      this.mode === "following" &&
      glide !== undefined &&
      glide < this.legal() - 0.5 &&
      this.effectiveRemaining() >= NEAR_BOTTOM_PX
    ) {
      this.mode = "reading";
      this.unreadSettling = false;
      this.capture();
    }
    this.publish();
  };

  dropFollow = (preferredAnchor?: HTMLElement): void => {
    this.flushPending(false);
    this.enterTask();
    this.intentGen++;
    this.flushShift();
    this.mode = "reading";
    this.followGap = 0;
    this.unreadSettling = false;
    this.positioningTargetId = undefined;
    this.remounted = undefined;
    this.activeInput = undefined;
    this.dragDeferredGeometry = false;
    this.capture(preferredAnchor, false);
    this.publish();
  };

  currentPlace(): ThreadPlaceAnchor | undefined {
    this.flushPending(false);
    if (this.mode === "following") return undefined;
    const saved = this.anchor?.messagePlace ?? this.anchor;
    const pane = this.pane;
    if (!pane || !this.wasActive || !this.shown()) {
      return saved ? { id: saved.id, top: saved.top } : undefined;
    }
    const row =
      saved &&
      (saved.owner ? this.ownerNode(saved.id) : messageElement(pane, saved.id));
    if (
      !saved ||
      this.ledger.physical !== pane.scrollTop ||
      !row ||
      !intersectsViewport(pane, row)
    ) {
      const fresh = this.readingLandmark(pane);
      const place = fresh?.messagePlace ?? fresh;
      return place ? { id: place.id, top: place.top } : undefined;
    }
    return { id: saved.id, top: saved.top };
  }

  private enterFollowing(notifyNavigate: boolean): void {
    this.flushPending(false);
    const el = this.pane;
    if (notifyNavigate) this.onNavigate?.();
    this.navigate("following");
    this._positioned = true;
    if (el && this.shown()) {
      if (!this.applyTallLatest(el)) {
        this.writeScroll("instant", this.max());
      }
    }
    this.publish();
  }

  private max(): number {
    return this.pane
      ? Math.max(0, this.pane.scrollHeight - this.pane.clientHeight)
      : 0;
  }

  private legal(): number {
    return Math.max(0, Math.min(this.max(), this.pane?.scrollTop ?? 0));
  }

  private effectiveTop(): number {
    const pane = this.pane;
    const glide = pane ? glideTarget(pane) : undefined;
    return glide !== undefined
      ? Math.max(0, Math.min(this.max(), glide))
      : this.legal();
  }

  private effectiveRemaining(): number {
    return Math.max(0, this.max() - this.effectiveTop());
  }

  private shown(): boolean {
    const el = this.pane;
    if (!el) return false;
    if (el.clientWidth > 0 && el.clientHeight > 0) {
      this.hadLayout = true;
      return true;
    }
    return this.isUnlaidOut() && !el.closest("[hidden]");
  }

  private isUnlaidOut(): boolean {
    // The component tests run in jsdom without browser layout.
    return import.meta.env?.VITEST === "true" && !this.hadLayout;
  }

  private isMeasuredToEnd(ownerId: string | undefined): boolean {
    if (this.isUnlaidOut()) return true;
    if (ownerId === undefined) return true;
    const start = this.layout.indexOf(ownerId);
    if (start === undefined) return false;
    for (let i = start; i < this.layout.count; i++) {
      const id = this.layout.key(i);
      if (!id || !this.layout.isMeasured(id)) return false;
    }
    return true;
  }

  private applyTallLatest(pane: HTMLElement): boolean {
    const row = this.tallLatest?.(pane);
    if (!row) return false;
    const box = row.getBoundingClientRect();
    if (box.height <= pane.clientHeight) return false;
    this.mode = "reading";
    this.unreadSettling = false;
    this.flushShift();
    const target = pane.scrollTop + box.top - pane.getBoundingClientRect().top;
    this.writeScroll("instant", target);
    this.capture(row, false);
    return true;
  }

  private writeScroll(kind: "correct" | "instant", target: number): void {
    const el = this.pane;
    if (!el || !this.shown()) return;
    const maxScroll = this.max();
    const next = Math.min(maxScroll, Math.max(0, Math.round(target)));
    const currentLegal = this.legal();
    // Even a single offset correction interrupts WebKit's animated Home
    // or End. Let that gesture finish or be replaced by new reader input.
    if (
      (kind === "instant" || this.activeInput !== "jump") &&
      (next !== Math.round(currentLegal) ||
        (kind === "instant" && next === maxScroll && el.scrollTop < maxScroll))
    ) {
      // Mac WebKit's momentum correction hides overflow for a task, which
      // destroys a native scrollbar the reader is currently holding.
      if (kind === "correct" && this.activeInput !== "scrollbar") {
        correctScrollTop(el, next - el.scrollTop);
      } else {
        el.scrollTop = next;
      }
    }
    this.ledger = { physical: el.scrollTop, maxScroll };
  }

  private takeMovement(): number {
    const maxScroll = this.max();
    const physical = this.pane?.scrollTop ?? 0;
    const top = this.legal();
    // Compare both physical samples in today's legal range. scrollHeight rounds
    // to an integer even when the platform clamps scrollTop at a fractional end.
    const expected = Math.max(0, Math.min(maxScroll, this.ledger.physical));
    const clamped =
      maxScroll < this.ledger.maxScroll &&
      this.ledger.physical >= maxScroll &&
      Math.abs(physical - maxScroll) <= 0.5;
    // Growing content can absorb an outward rubber-band sample. Keep
    // the previous pin until the reader actually moves back from the end.
    const outward =
      this.mode === "following" &&
      this.followGap === 0 &&
      this.ledger.maxScroll > 0 &&
      this.ledger.physical >= this.ledger.maxScroll &&
      maxScroll > this.ledger.maxScroll &&
      physical > this.ledger.physical &&
      macWebKit() &&
      this.pane?.closest('[data-height="content"]') != null;
    const delta = clamped || outward ? 0 : top - expected;
    this.ledger = { physical, maxScroll };
    return delta;
  }

  private classify(reshown = false): number {
    const delta = this.takeMovement();
    if (!delta || reshown || this.mode === "positioning") return 0;
    this.motion?.(this.intentGen);
    this.beginInput();
    // A measurement can see the drag before the scroll event. At the thumb's
    // top the reader wants the new page. A wheel hitting zero keeps its offset.
    if (
      delta < 0 &&
      this.activeInput === "scrollbar" &&
      this.legal() <= 0.5 &&
      this.scrollShift > 0
    ) {
      this.clearShift();
      this.ledger.maxScroll = this.max();
    }
    this.followMovement(delta, this.effectiveRemaining());
    return delta;
  }

  private followMovement(delta: number, effectiveRemaining: number): void {
    if (effectiveRemaining >= NEAR_BOTTOM_PX) {
      // Leave follow once reader scrolling moves >= 80 px away from bottom;
      // downward scrolling never drops follow if simultaneous growth briefly
      // widened effectiveRemaining.
      if (delta < 0 || this.mode !== "following") {
        this.mode = "reading";
        this.unreadSettling = false;
      }
      return;
    }
    // Pure proximity (< 80 px): a following reader stays following regardless
    // of direction; a reading reader scrolling down into < 80 px enters follow.
    if (delta > 0) {
      this.mode = "following";
    }
    if (this.mode === "following") {
      this.followGap = Math.max(0, this.max() - this.legal());
    }
  }

  private capture(preferred?: HTMLElement, line = false): void {
    if (!this.pane || !this.visible || this.mode === "positioning") {
      return;
    }
    this.anchor = preferred
      ? captureLandmark(this.pane, preferred, line)
      : this.readingLandmark(this.pane);
  }

  private landmarkElement(
    pane: HTMLElement,
    anchor: Landmark,
  ): HTMLElement | undefined {
    return anchor.owner
      ? this.nodes.get(anchor.id)
      : findLandmark(pane, anchor, this.model?.ownerOf);
  }

  private readingLandmark(pane: HTMLElement): Landmark | undefined {
    if (!this.isUnlaidOut() && this.layout.count > 0) {
      const offset = this.naturalScrollTop - this.origin;
      const range = this.layout.getRangeForOffsets(
        offset,
        offset + pane.clientHeight,
      );
      if (range.start < range.end) {
        const id = this.layout.key(range.start);
        if (id && !this.nodes.has(id)) {
          // A large jump can outrun React while stale rows from the old window
          // still peek into the bottom of the viewport. Anchor the true first
          // intersecting unit so mounting rows above a stale row never shifts scrollTop.
          return {
            id,
            top: this.layout.start(range.start) - offset,
            owner: true,
            line: false,
          };
        }
      }
    }
    const visible = captureLandmark(pane);
    if (visible) return visible;
    if (this.isUnlaidOut()) return undefined;
    // A thumb drag can outrun React. Keep the destination owner's offset until
    // its committed subtree supplies the actual intersecting message.
    const offset = this.naturalScrollTop - this.origin;
    const i = this.layout.getRangeForOffsets(
      offset,
      offset + pane.clientHeight,
    ).start;
    const id = this.layout.key(i);
    if (id && offset + pane.clientHeight > 0) {
      return {
        id,
        top: this.layout.start(i) - offset,
        owner: true,
        line: false,
      };
    }
    return undefined;
  }

  private reconcileBeforePaint(
    entries?: readonly ResizeObserverEntry[],
    revealed = false,
    added?: ReadonlyMap<string, HTMLElement>,
  ): void {
    const prev = this.flushOnPublish;
    this.flushOnPublish = true;
    try {
      this.reconcile(entries, revealed, added);
    } finally {
      this.flushOnPublish = prev;
    }
  }

  private reconcile(
    entries?: readonly ResizeObserverEntry[],
    reshown = false,
    added?: ReadonlyMap<string, HTMLElement>,
  ): void {
    const el = this.pane;
    const rowsContainer = this.rowsContainer;
    const list = this.list;
    const model = this.model;
    if (!el || !rowsContainer || !list || !model) return;

    const wasVisible = this.visible;
    this.visible = this.shown();
    if (!this.visible) return;
    this.cancelPendingCommit();
    this.enterTask();

    if (
      (reshown || !wasVisible) &&
      this._positioned &&
      el.scrollTop !== this.ledger.physical &&
      (wasVisible || this.hadLayout)
    ) {
      this.activeInput = undefined;
      this.writeScroll(
        this.mode === "reading" ? "correct" : "instant",
        this.ledger.physical,
      );
    }

    const wasFollowing = this.following;
    const movement = this.classify(reshown || !wasVisible);
    if (movement && this.anchor) {
      if (wasFollowing) {
        this.capture();
      } else {
        this.anchor.top -= movement;
        const row = this.landmarkElement(el, this.anchor);
        if (!row || !intersectsViewport(el, row)) this.capture();
      }
    }

    const geometry = this.ingestMeasurements(
      el,
      list,
      model,
      !wasVisible,
      entries,
      added,
    );
    const solution = solveScrollTransition(geometry);
    this.applyScrollAndPublish(solution, geometry.row, movement, !wasVisible);
  }

  private ingestMeasurements(
    el: HTMLElement,
    list: HTMLElement,
    model: ThreadLayoutModel,
    revealed: boolean,
    entries?: readonly ResizeObserverEntry[],
    added?: ReadonlyMap<string, HTMLElement>,
  ) {
    const unlaidOut = this.isUnlaidOut();
    const top = this.legal();
    const width = unlaidOut
      ? 0
      : list.getBoundingClientRect().width || list.clientWidth;
    const changed = model !== this.applied || width !== this.layout.width;

    const oldOrigin = this.origin;
    const first = this.layout.getRangeForOffsets(
      top - oldOrigin + this.scrollShift,
      Infinity,
    ).start;
    const firstId = this.layout.key(first);
    const oldStart = this.layout.start(first);

    this.origin = unlaidOut
      ? 0
      : list.getBoundingClientRect().top -
        el.getBoundingClientRect().top +
        el.scrollTop;

    if (changed) {
      this.layout.update(width, model.items);
      this.applied = model;
    }

    if (!unlaidOut) {
      this.measurements?.ingest(
        this.layout,
        changed || revealed,
        entries,
        added,
      );
      this.layout.calibrateUnmeasured();
    }

    const listBottom = list.getBoundingClientRect().bottom;
    const endBottom =
      (this.endElement ?? this.rowsContainer)?.getBoundingClientRect().bottom ??
      listBottom;
    const tailHeight = Math.max(0, endBottom - listBottom);
    const prevTailHeight = this.tailHeight;
    const tailGrew = tailHeight > prevTailHeight;
    this.tailHeight = tailHeight;

    if (
      this.remounted &&
      !this.remounted.line &&
      !this.remounted.owner &&
      messageElement(el, this.remounted.id)
    ) {
      this.anchor = this.remounted;
      this.remounted = undefined;
    }

    const anchor = this.anchor;
    const row = anchor && this.landmarkElement(el, anchor);
    if (
      anchor &&
      !row &&
      !anchor.line &&
      !anchor.owner &&
      !anchor.group &&
      this.mode === "reading"
    ) {
      this.remounted = anchor;
    }
    const deferCorrection =
      !unlaidOut &&
      // A newly revealed root is outside the shifted list. Moving only
      // the replies would place them over the root.
      Math.abs(this.origin - oldOrigin) < 0.5 &&
      !anchor?.line &&
      model.deferScrollCorrection &&
      !!(ownerElement(row ?? null) || (!row && firstId));

    // During an active gesture the solve can absorb a shrinking list into
    // scrollShift; defer writing list.style.height until after solve so the
    // browser does not clamp scrollTop prematurely.
    if (!unlaidOut) {
      this.positionRows();
      if (!deferCorrection || !this.activeInput || this.mode !== "reading") {
        this.applyHeight();
      }
    }

    const physicalReadback = el.scrollTop;
    let desiredLandmark = top;
    let unread: UnreadLineGeometry | undefined;

    if (anchor && row) {
      const isGroup = !!anchor.group && !!row.dataset.activityGroupId;
      const at = landmarkOffset(
        el,
        row,
        anchor.line || !!anchor.owner,
        isGroup,
      );
      const h = row.getBoundingClientRect().height;
      const desiredTop =
        h > 0 && anchor.top + h <= 0 && !anchor.owner ? 0 : anchor.top;
      desiredLandmark = physicalReadback + at - desiredTop;

      if (anchor.line) {
        const cover = scrollCover(el, row);
        const allMeasured = this.isMeasuredToEnd(anchor.id);
        const measuredToEnd =
          this.unreadSettling &&
          allMeasured &&
          physicalReadback + at - cover >= this.max() - 0.5;
        if (allMeasured) this.unreadSettling = false;
        unread = {
          top: at,
          cover,
          measuredToEnd,
          tailGrew,
          viewport: el.clientHeight,
        };
      }
    } else if (!unlaidOut && firstId && top + el.clientHeight >= oldOrigin) {
      const index = this.layout.indexOf(model.ownerOf.get(firstId) ?? firstId);
      if (index !== undefined) {
        desiredLandmark +=
          this.layout.start(index) - oldStart + this.origin - oldOrigin;
      }
    }

    const legalMax = this.max();
    const extentChange = unlaidOut
      ? 0
      : this.layout.total - this.scrollShift - this.appliedHeight;

    return {
      row,
      mode: this.mode,
      physicalReadback,
      legalMax,
      extentChange,
      scrollShift: this.scrollShift,
      origin: this.origin,
      total: this.layout.total,
      activeInput: !!this.activeInput,
      deferCorrection,
      followGap: this.followGap,
      desiredLandmark,
      unread,
    };
  }

  private applyScrollAndPublish(
    solution: ScrollTransitionResult,
    row: HTMLElement | undefined,
    movement: number,
    revealed: boolean,
  ): void {
    const pane = this.pane;
    const unlaidOut = this.isUnlaidOut();
    // Avoid scrolling into temporary overflow while the flow height is held.
    const fits =
      this.holdSheetHeight &&
      this.scrollShift === 0 &&
      pane &&
      this.origin +
        Math.min(this.appliedHeight, this.layout.total) +
        this.tailHeight <=
        pane.clientHeight + 0.5;
    const target = fits ? 0 : solution.target;
    this.mode = solution.mode;

    if (this.scrollShift !== solution.shift) {
      this.scrollShift = unlaidOut ? 0 : solution.shift;
      if (this.scrollShift !== 0) this.dragDeferredGeometry = true;
      if (!unlaidOut) this.positionRows();
    }
    if (!unlaidOut) this.applyHeight();
    if (!this.activeInput && this.scrollShift === 0) {
      this.dragDeferredGeometry = false;
    }

    const { snapped } = solution;
    const isFollowing = this.mode === "following";
    if (isFollowing && pane) {
      if (this.applyTallLatest(pane)) {
        // The row is already captured and we are now reading.
        this.publish(revealed);
        return;
      }
      this.writeScroll(snapped ? "instant" : "correct", target);
      if (snapped) {
        this.followGap = 0;
      } else {
        const actualGap = Math.max(0, this.max() - this.legal());
        if (actualGap < this.followGap - 1) {
          this.followGap = actualGap;
        }
      }
    } else if (this.mode === "reading") {
      this.writeScroll("correct", target);
    } else {
      this.ledger.maxScroll = this.max();
    }

    const anchor = this.anchor;
    const owner = anchor && this.model?.ownerOf.get(anchor.id);
    if (isFollowing && this.followGap === 0 && !anchor?.line) {
      this.anchor = undefined;
    } else if (
      // The jump skipped this correction. Its settle must not apply it late.
      this.activeInput === "jump" ||
      movement ||
      snapped ||
      !anchor ||
      (anchor.owner && row) ||
      (!anchor.line && !anchor.owner && row && !ownerElement(row))
    ) {
      this.capture();
    } else if (anchor.line && this.following && row && pane) {
      if (landmarkOffset(pane, row, true) < scrollCover(pane, row) - 0.5) {
        this.capture();
      } else {
        this.capture(row, true);
      }
    } else if (row && !anchor.line && (target < 0 || target > this.max())) {
      this.capture(row, anchor.line);
    } else if (!row && (isFollowing || !owner || this.nodes.has(owner))) {
      this.capture();
    }

    this.publish(revealed);
  }

  private positionRows(): void {
    for (const [id, node] of this.nodes) {
      const index = this.layout.indexOf(id);
      if (index === undefined) continue;
      const top = `${this.layout.start(index) - this.scrollShift}px`;
      if (node.style.top !== top) node.style.top = top;
    }
  }

  private currentFrozenHeight(naturalHeight: number): number | undefined {
    if (
      !this.activeInput ||
      this.mode !== "reading" ||
      !this.list ||
      !this.pane ||
      this.legal() <= 0.5 ||
      this.legal() + this.pane.clientHeight >= this.origin + naturalHeight ||
      this.nearShiftEdge()
    ) {
      return undefined;
    }
    const currentHeight = this.appliedHeight;
    if (currentHeight <= 0) return undefined;
    // Only suppress small residual measurement twitch during an active drag so
    // Chromium's scrollbar thumb tracks 1:1; allow real structural changes such
    // as older-page prepends or large branch expansions to update immediately.
    const drift = Math.abs(naturalHeight - currentHeight);
    if (drift > Math.max(this.pane.clientHeight, currentHeight * 0.08)) {
      return undefined;
    }
    return currentHeight;
  }

  private applyHeight(force = false): void {
    if (!this.list || this.holdSheetHeight) return;
    // Round to integer CSS pixels so Chromium's 6-significant-digit CSSOM
    // serialization never truncates a tall list's style.height mid-drag.
    const naturalHeight = Math.round(
      Math.max(0, this.layout.total - this.scrollShift),
    );
    if (!force && this.currentFrozenHeight(naturalHeight) !== undefined) {
      if (naturalHeight !== this.appliedHeight) {
        this.dragDeferredGeometry = true;
      }
      return;
    }
    this.appliedHeight = naturalHeight;
    const height = `${naturalHeight}px`;
    if (this.list.style.height !== height) this.list.style.height = height;
  }

  private nearShiftEdge(): boolean {
    return nearShiftEdge(
      this.scrollShift,
      this.legal(),
      this.origin,
      this.layout.total,
    );
  }

  private clearShift(): void {
    this.scrollShift = 0;
    if (!this.isUnlaidOut()) {
      this.positionRows();
      this.applyHeight(true);
    }
  }

  private flushShift(kind: "instant" | "correct" = "correct"): void {
    if (!this.scrollShift || !this.visible) return;
    const absolute = this.legal() + this.scrollShift;
    this.clearShift();
    this.writeScroll(kind, absolute);
    if (absolute < 0 || absolute > this.max()) this.capture();
  }

  private cancelPendingCommit(): void {
    if (this.pendingCommitFrame) {
      cancelAnimationFrame(this.pendingCommitFrame);
      this.pendingCommitFrame = 0;
    }
    this.pendingCommit = false;
  }

  private enterTask(): void {
    if (this.inTask) return;
    this.inTask = true;
    queueMicrotask(() => {
      this.inTask = false;
    });
  }

  private beginInput(): void {
    this.layout.freezeCalibration();
    this.remounted = undefined;
    if (this.mode === "positioning") {
      this.mode = "reading";
      this.positioningTargetId = undefined;
      this._positioned = true;
    }
    if (!this.activeInput) {
      this.intentGen++;
      this.motion?.(this.intentGen);
    }
    this.activeInput ??= "relative";
  }

  private navigate(mode: ThreadScrollMode): void {
    this.intentGen++;
    this.flushShift();
    this.mode = mode;
    this.followGap = 0;
    this.activeInput = undefined;
    this.dragDeferredGeometry = false;
    this.unreadSettling = false;
    if (mode !== "positioning") this.positioningTargetId = undefined;
    this.anchor = undefined;
    this.remounted = undefined;
    this.ledger = {
      physical: this.pane?.scrollTop ?? 0,
      maxScroll: this.max(),
    };
  }

  private publish(force = false): void {
    const pane = this.pane;
    if (!pane || !this.visible) return;

    const unlaidOut = this.isUnlaidOut();
    let rows: MountedThreadRow[];
    let height: number;

    if (unlaidOut) {
      rows = [];
      for (let i = 0; i < this.layout.count; i++) {
        const id = this.layout.key(i);
        if (id !== undefined) {
          rows.push({ id, index: i, top: 0 });
        }
      }
      height = 0;
    } else {
      const vh = pane.clientHeight;
      const buffer = Math.min(1200, Math.max(800, vh));
      let startPx: number;
      if (this.mode === "positioning") {
        const destId =
          this.positioningTargetId ?? this.commitOptions?.destinationOwnerId;
        const destIdx =
          destId !== undefined
            ? this.layout.indexOf(this.model?.ownerOf.get(destId) ?? destId)
            : undefined;
        startPx =
          destIdx !== undefined
            ? this.layout.start(destIdx)
            : Math.max(0, this.layout.total - vh);
      } else {
        startPx = this.legal() - this.origin + this.scrollShift;
      }

      const range = this.layout.getRangeForOffsets(
        startPx - buffer,
        startPx + vh + buffer,
      );

      const held =
        this.browserHolds?.collect(
          this.layout,
          this.model?.ownerOf,
          this.applied?.items ?? this.model?.items,
        ) ?? new Set<number>();
      for (const id of this.pins) {
        const idx = this.layout.indexOf(this.model?.ownerOf.get(id) ?? id);
        if (idx !== undefined) held.add(idx);
      }

      rows = [];
      for (const index of computeMountedIndices(range, held)) {
        const id = this.layout.key(index);
        if (id !== undefined) {
          rows.push({
            id,
            index,
            top: this.layout.start(index) - this.scrollShift,
          });
        }
      }
      const naturalHeight = Math.round(
        Math.max(0, this.layout.total - this.scrollShift),
      );
      // The React snapshot also writes the list height.
      if (this.holdSheetHeight) {
        height = this.appliedHeight;
      } else {
        const frozen = this.currentFrozenHeight(naturalHeight);
        if (frozen !== undefined && naturalHeight !== frozen) {
          this.dragDeferredGeometry = true;
        }
        height = frozen ?? naturalHeight;
        this.appliedHeight = height;
      }
    }

    const showJump =
      this.mode !== "positioning" &&
      this.effectiveRemaining() >= NEAR_BOTTOM_PX;

    const old = this.frame;
    const unchanged =
      !force &&
      old.mode === this.mode &&
      old.shift === this.scrollShift &&
      old.showJump === showJump &&
      old.height === height &&
      old.unlaidOut === unlaidOut &&
      old.rows.length === rows.length &&
      rows.every(
        (row, i) =>
          row.id === old.rows[i]?.id &&
          row.index === old.rows[i]?.index &&
          row.top === old.rows[i]?.top,
      );
    if (unchanged && (!this.publishFrame || this.measurements?.delivering)) {
      return;
    }

    this.frame = {
      rows,
      height,
      shift: this.scrollShift,
      mode: this.mode,
      showJump,
      unlaidOut,
    };

    const notify = () => {
      for (const listener of this.listeners) listener();
    };
    // Never flush React synchronously inside ResizeObserver delivery: flushing
    // passive effects mid-delivery can mount row observers on shallower
    // ancestors (such as the scroll pane) and trigger WebKit's RO loop error.
    // Imperative row tops, list height and scrollTop are already applied above.
    if (this.measurements?.delivering && !unlaidOut) {
      if (!this.publishFrame) {
        this.publishFrame = requestAnimationFrame(() => {
          this.publishFrame = 0;
          if (!this.pane) return;
          this.beforePaint(notify);
        });
      }
      return;
    }
    if (this.publishFrame) {
      cancelAnimationFrame(this.publishFrame);
      this.publishFrame = 0;
    }
    if (this.flushOnPublish) {
      this.beforePaint(notify);
    } else {
      notify();
    }
  }
}
