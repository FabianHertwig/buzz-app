import {
  createContext,
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type CSSProperties,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import type { Navigation } from "../navigation/controller";
import { claimPaneRoute } from "../navigation/service";
import { withoutJoin } from "../navigation/targets";
import type { PagesReader } from "../pages/service";
import { useHeaderChannel } from "../relay/listed-channel";
import { useRelayConnection } from "../relay/react";
import type { RelayData } from "../relay/service";
import { PanelFrame } from "../panels/PanelFrame";
import { Panel } from "../../shared/design-system/ui/Panel";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import {
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRoot,
  MenuSeparator,
  MenuTrigger,
} from "../../shared/design-system/ui/Menu";
import { DotsThreeIcon } from "../../shared/design-system/icons";
import {
  closePane,
  evenShares,
  fits,
  focusPane,
  isPaneTarget,
  MAIN_PANE,
  movePane,
  openBeside,
  replacePane,
  resizePair,
  setWidths,
  stepFocus,
  stepPane,
  visiblePanes,
  type Layout,
  type Pane,
  type PaneTarget,
} from "./model";
import { PaneDrag, rowSource, type DragSource, type Drop } from "./drag";
import {
  ExtraPaneContent,
  PaneFocusedProvider,
  PaneNavigatorProvider,
  pageForTarget,
} from "./PaneContent";
import { mirrorDocument, onWindowClosed, openPaneWindow } from "./pane-window";
import { useLayout, type LayoutStore } from "./store";
import handleStyles from "../panels/ResizeHandle.module.css";
import styles from "./Layout.module.css";

/** Opening things in panes from outside the row: sidebar row menus. */
export type PaneActions = Readonly<{
  canOpenBeside: boolean;
  openBeside(target: PaneTarget): void;
  openInWindow(target: PaneTarget): void;
}>;
const PaneActionsContext = createContext<PaneActions | undefined>(undefined);
export function usePaneActions() {
  return useContext(PaneActionsContext);
}

/** Panes narrower than this don't open; the row shows only the focused pane
 * when they wouldn't all fit. Today's main minimum. */
const MIN_REM = 20;
const newId = () => `pane-${crypto.randomUUID().slice(0, 8)}`;

type PoppedPane = Readonly<{
  id: string;
  target: PaneTarget;
  root: HTMLElement;
  close(): void;
}>;

export function PaneRow({
  store,
  pages,
  navigation,
  relay,
  conversation,
  main,
  children,
}: {
  store: LayoutStore;
  pages: PagesReader;
  /** The app's own navigation, which the main pane shows. */
  navigation: Navigation;
  relay: RelayData;
  /** The conversation target for a sidebar row's channel. */
  conversation(channelId: string): PaneTarget | undefined;
  /** The main pane's content: the app's routed page. */
  main: ReactNode;
  /** The sidebar and everything else that opens things in panes. */
  children(row: ReactNode): ReactNode;
}) {
  const layout = useLayout(store);
  const row = useRef<HTMLDivElement>(null);
  const preview = useRef<HTMLDivElement>(null);
  const slot = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [rem, setRem] = useState(16);
  useLayoutEffect(() => {
    const element = row.current;
    if (!element) return;
    setRem(
      Number.parseFloat(
        getComputedStyle(element.ownerDocument.documentElement).fontSize,
      ) || 16,
    );
    const observer = new ResizeObserver(([entry]) => {
      const inline = entry?.contentBoxSize?.[0]?.inlineSize;
      setWidth(Math.round(inline ?? element.clientWidth));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const minWidth = MIN_REM * rem;
  const gap = rem * 0.25;
  const shown = useMemo(
    () => (width ? visiblePanes(layout, width, minWidth, gap) : layout.panes),
    [layout, width, minWidth, gap],
  );
  const shownIds = new Set(shown.map((pane) => pane.id));
  // The bar shows whenever there are panes to reach, even if only one fits.
  const multi = layout.panes.length > 1;
  const canOpenBeside =
    !!width &&
    fits(layout.panes.length + 1, width, minWidth, gap) &&
    layout.panes.length < 4;

  // Extra panes' navigators, so the focused one can claim opens.
  const [navigators, setNavigators] = useState<ReadonlyMap<string, Navigation>>(
    () => new Map(),
  );
  const registrations = useRef(
    new Map<string, (nav: Navigation | undefined) => void>(),
  );
  const registerFor = useCallback((id: string) => {
    let register = registrations.current.get(id);
    if (!register) {
      register = (nav) => {
        setNavigators((current) => {
          const next = new Map(current);
          if (nav) next.set(id, nav);
          else next.delete(id);
          return next;
        });
      };
      registrations.current.set(id, register);
    }
    return register;
  }, []);
  useEffect(() => {
    if (layout.focused === MAIN_PANE) return;
    const focused = navigators.get(layout.focused);
    if (!focused) return;
    return claimPaneRoute((target, options) =>
      isPaneTarget(withoutJoin(target))
        ? focused.open(target, options)
        : undefined,
    );
  }, [layout.focused, navigators]);

  const mainTarget = useCallback(() => {
    const { attempt } = navigation.snapshot();
    const target = withoutJoin(attempt.address ?? attempt.entry.target);
    return isPaneTarget(target) ? target : undefined;
  }, [navigation]);
  const targetOf = useCallback(
    (pane: Pane) => (pane.id === MAIN_PANE ? mainTarget() : pane.target),
    [mainTarget],
  );
  // The main pane's fit follows what it shows.
  useSyncExternalStore(
    navigation.subscribe ?? noSubscribe,
    navigation.snapshot,
    navigation.snapshot,
  );

  // Pop-out windows: the pane renders into the window's document from here.
  const [popped, setPopped] = useState<readonly PoppedPane[]>([]);
  const openInWindow = useCallback((target: PaneTarget) => {
    const opened = openPaneWindow();
    if (!opened) return false;
    const mirror = mirrorDocument(opened);
    const id = newId();
    const stopWatching = onWindowClosed(opened, () => {
      mirror.stop();
      setPopped((current) => current.filter((item) => item.id !== id));
    });
    const close = () => {
      stopWatching();
      mirror.stop();
      opened.close();
      setPopped((current) => current.filter((item) => item.id !== id));
    };
    setPopped((current) => [
      ...current,
      { id, target, root: mirror.root, close },
    ]);
    return true;
  }, []);
  // Closing the main window's row closes its pop-outs.
  const poppedNow = useRef(popped);
  poppedNow.current = popped;
  useEffect(
    () => () => {
      for (const item of poppedNow.current) item.close();
    },
    [],
  );

  // Closing or popping out the main pane moves its neighbour's content in.
  const vacate = useCallback(
    (id: string) => {
      const current = store.get();
      if (id !== MAIN_PANE) return store.set(closePane(current, id));
      const at = current.panes.findIndex((pane) => pane.id === MAIN_PANE);
      const heir = current.panes[at + 1] ?? current.panes[at - 1];
      if (!heir?.target) return;
      void navigation.open(heir.target);
      store.set(focusPane(closePane(current, heir.id), MAIN_PANE));
    },
    [navigation, store],
  );
  const popOut = useCallback(
    (id: string) => {
      const pane = store.get().panes.find((item) => item.id === id);
      const target = pane && targetOf(pane);
      if (!target || !openInWindow(target)) return;
      if (store.get().panes.length > 1) vacate(id);
    },
    [store, targetOf, openInWindow, vacate],
  );
  const openBesideFocused = useCallback(
    (target: PaneTarget) => {
      const next = openBeside(
        store.get(),
        store.get().focused,
        "after",
        target,
        newId(),
      );
      if (next) store.set(next);
    },
    [store],
  );
  const show = useCallback(
    (target: PaneTarget, pane: string) => {
      if (pane === MAIN_PANE) {
        void navigation.open(target);
        store.set(focusPane(store.get(), MAIN_PANE));
      } else store.set(replacePane(store.get(), pane, target));
    },
    [navigation, store],
  );

  const actions = useMemo<PaneActions>(
    () => ({
      canOpenBeside,
      openBeside: openBesideFocused,
      openInWindow: (target) => void openInWindow(target),
    }),
    [canOpenBeside, openBesideFocused, openInWindow],
  );

  // Drags: from a sidebar row once it leaves the sidebar, or a pane by its bar.
  const drag = useRef<PaneDrag | undefined>(undefined);
  const geometry = useMemo(
    () => ({
      panes: () => [
        ...(row.current?.querySelectorAll<HTMLElement>(
          ":scope > [data-pane]:not([hidden])",
        ) ?? []),
      ],
      count: () => store.get().panes.length,
      minWidth: () => minWidth,
      gap: () => gap,
    }),
    [store, minWidth, gap],
  );
  const commit = useCallback(
    (source: DragSource, drop: Drop | undefined) => {
      if (!drop) return;
      if (source.kind === "target") {
        if (drop.kind === "replace") show(source.target, drop.pane);
        else if (drop.kind === "beside") {
          const next = openBeside(
            store.get(),
            drop.pane,
            drop.side,
            source.target,
            newId(),
          );
          if (next) store.set(next);
        }
        return;
      }
      if (drop.kind === "beside")
        store.set(movePane(store.get(), source.id, drop.pane, drop.side));
      else if (drop.kind === "window") popOut(source.id);
    },
    [show, store, popOut],
  );
  const begin = useCallback(
    (source: DragSource) => {
      const element = row.current;
      if (!element || !preview.current || !slot.current || drag.current) return;
      drag.current = new PaneDrag(
        source,
        element,
        preview.current,
        slot.current,
        geometry,
        (drop) => {
          drag.current = undefined;
          commit(source, drop);
        },
      );
      return drag.current;
    },
    [geometry, commit],
  );
  useSidebarDrag(begin, conversation, drag);

  // Keyboard: split, close, and move focus or the pane between panes.
  const keyboardFocus = useRef(false);
  const focusShown = useCallback(
    (id: string) => {
      keyboardFocus.current = true;
      store.set(focusPane(store.get(), id));
    },
    [store],
  );
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.defaultPrevented) return;
      const current = store.get();
      if (!event.altKey && !event.shiftKey && event.key === "\\") {
        const pane = current.panes.find((item) => item.id === current.focused);
        const target = pane && targetOf(pane);
        if (target && canOpenBeside) openBesideFocused(target);
      } else if (event.altKey && (event.code === "KeyW" || event.key === "w")) {
        if (current.panes.length > 1) vacate(current.focused);
      } else if (
        event.altKey &&
        (event.key === "ArrowLeft" || event.key === "ArrowRight")
      ) {
        const step = event.key === "ArrowLeft" ? -1 : 1;
        keyboardFocus.current = true;
        store.set(
          event.shiftKey
            ? stepPane(current, current.focused, step)
            : stepFocus(current, step),
        );
      } else return;
      event.preventDefault();
    };
    window.addEventListener("keydown", keydown, true);
    return () => window.removeEventListener("keydown", keydown, true);
  }, [store, targetOf, canOpenBeside, openBesideFocused, vacate]);
  // A keyboard focus move puts focus in the pane and shows its hairline.
  useEffect(() => {
    const element = row.current?.querySelector<HTMLElement>(
      `:scope > [data-pane="${CSS.escape(layout.focused)}"]`,
    );
    if (!element) return;
    if (keyboardFocus.current) {
      keyboardFocus.current = false;
      if (!element.contains(document.activeElement))
        element.focus({ preventScroll: true });
      element.toggleAttribute("data-pane-keyboard", true);
    }
    const clear = () => element.removeAttribute("data-pane-keyboard");
    element.addEventListener("pointerdown", clear, { once: true });
    return () => {
      element.removeEventListener("pointerdown", clear);
      clear();
    };
  }, [layout.focused]);

  const focus = (id: string) => store.set(focusPane(store.get(), id));
  const hidden = layout.panes.filter((pane) => !shownIds.has(pane.id));
  const shownIndex = new Map(shown.map((pane, index) => [pane.id, index]));
  const content = (
    <div ref={row} className={styles.row} data-pane-count={shown.length}>
      {layout.panes.map((pane, index) => {
        const visible = shownIds.has(pane.id);
        const position = shownIndex.get(pane.id) ?? 0;
        return (
          <Fragment key={pane.id}>
            {visible && position > 0 && (
              <PaneDivider
                store={store}
                row={row}
                left={shown[position - 1]?.id ?? ""}
                right={pane.id}
                minWidth={minWidth}
                order={position * 2 - 1}
                value={leftShare(layout, shown[position - 1]?.id, pane.id)}
              />
            )}
            <section
              data-pane={pane.id}
              data-pane-fit={paneFit(targetOf(pane))}
              data-pane-pinned={layout.widths?.[pane.id] ? "" : undefined}
              data-pane-focused={
                (multi && layout.focused === pane.id) || undefined
              }
              hidden={!visible}
              tabIndex={-1}
              aria-label={multi ? "Pane" : undefined}
              className={styles.pane}
              style={
                {
                  // Sized panes take their width from CSS (Layout.module.css).
                  flexGrow:
                    layout.widths?.[pane.id] ||
                    paneFit(targetOf(pane)) === "reading"
                      ? undefined
                      : (layout.shares[index] ?? 1),
                  order: position * 2,
                  "--pane-width": layout.widths?.[pane.id]
                    ? `${layout.widths[pane.id]}px`
                    : undefined,
                } as CSSProperties
              }
              onPointerDownCapture={() => focus(pane.id)}
              onFocusCapture={() => focus(pane.id)}
            >
              {multi && (
                <PaneBar
                  pane={pane}
                  title={
                    <PaneTitle
                      target={targetOf(pane)}
                      pages={pages}
                      relay={relay}
                    />
                  }
                  layout={layout}
                  hidden={hidden}
                  canOpenBeside={canOpenBeside}
                  pages={pages}
                  relay={relay}
                  targetOf={targetOf}
                  onDrag={(event) => startPaneDrag(event, pane.id, begin)}
                  onOpenBeside={() => {
                    const target = targetOf(pane);
                    const next =
                      target &&
                      openBeside(
                        store.get(),
                        pane.id,
                        "after",
                        target,
                        newId(),
                      );
                    if (next) store.set(next);
                  }}
                  onPopOut={() => popOut(pane.id)}
                  onMove={(step) =>
                    store.set(stepPane(store.get(), pane.id, step))
                  }
                  onClose={() => vacate(pane.id)}
                  onShow={focusShown}
                />
              )}
              <PaneFocusedProvider value={layout.focused === pane.id}>
                <div className={styles.body}>
                  <Panel as="div" flat joined>
                    {pane.id === MAIN_PANE ? (
                      <PaneNavigatorProvider navigation={navigation}>
                        {main}
                      </PaneNavigatorProvider>
                    ) : pane.target ? (
                      <PanelFrame scope={undefined}>
                        <ExtraPaneContent
                          target={pane.target}
                          pages={pages}
                          onTarget={(target) =>
                            store.set((current) =>
                              replacePaneQuietly(current, pane.id, target),
                            )
                          }
                          registerNavigation={registerFor(pane.id)}
                        />
                      </PanelFrame>
                    ) : null}
                  </Panel>
                </div>
              </PaneFocusedProvider>
            </section>
          </Fragment>
        );
      })}
      {(["start", "end"] as const).map((side) => {
        const edge = side === "start" ? shown[0] : shown[shown.length - 1];
        if (!edge) return null;
        const sized =
          !!layout.widths?.[edge.id] || paneFit(targetOf(edge)) === "reading";
        return sized ? (
          <PaneEdge
            key={`${side}:${edge.id}`}
            store={store}
            row={row}
            pane={edge.id}
            side={side}
            minWidth={minWidth}
          />
        ) : null;
      })}
      <div ref={slot} className={styles.slot} aria-hidden="true" />
      <div ref={preview} className={styles.preview} aria-hidden="true" />
    </div>
  );
  return (
    <PaneActionsContext.Provider value={actions}>
      {children(content)}
      {popped.map((item) =>
        createPortal(
          <PoppedPane
            key={item.id}
            item={item}
            pages={pages}
            relay={relay}
            onReturn={() => {
              item.close();
              const next = openBeside(
                store.get(),
                store.get().focused,
                "after",
                item.target,
                newId(),
              );
              if (next) store.set(next);
              else show(item.target, store.get().focused);
            }}
          />,
          item.root,
          item.id,
        ),
      )}
    </PaneActionsContext.Provider>
  );
}

const noSubscribe = () => () => {};

/** How a pane sizes: conversations sit at the reading measure; pages that
 * need the room fill. */
function paneFit(target: PaneTarget | undefined): "reading" | "fill" {
  if (!target) return "fill";
  if (target.kind === "conversation") return "reading";
  return target.pluginId === "buzz.channels" && target.pageId === "channels"
    ? "reading"
    : "fill";
}

/** The left pane's percentage of the pair a divider sits between. */
function leftShare(layout: Layout, left: string | undefined, right: string) {
  const share = (id: string | undefined) =>
    layout.shares[layout.panes.findIndex((pane) => pane.id === id)] ?? 1;
  return Math.round((share(left) / (share(left) + share(right))) * 100);
}

/** The pane's own navigation moved: save it without stealing focus. */
function replacePaneQuietly(
  layout: Layout,
  id: string,
  target: PaneTarget,
): Layout {
  const pane = layout.panes.find((item) => item.id === id);
  if (!pane || pane.target === target) return layout;
  return { ...replacePane(layout, id, target), focused: layout.focused };
}

function startPaneDrag(
  event: ReactPointerEvent<HTMLElement>,
  id: string,
  begin: (source: DragSource) => PaneDrag | undefined,
) {
  if (
    event.button !== 0 ||
    (event.target as Element).closest("button, [role=menuitem]")
  )
    return;
  const handle = event.currentTarget;
  const start = { x: event.clientX, y: event.clientY };
  const pointer = event.pointerId;
  let active: PaneDrag | undefined;
  const label =
    handle.querySelector("[data-pane-title]")?.textContent ?? "Pane";
  const move = (next: PointerEvent) => {
    if (next.pointerId !== pointer) return;
    if (
      !active &&
      Math.hypot(next.clientX - start.x, next.clientY - start.y) < 4
    )
      return;
    active ??= begin({ kind: "pane", id, label });
    active?.move(next.clientX, next.clientY);
  };
  const up = (next: PointerEvent) => {
    if (next.pointerId !== pointer) return;
    stop();
    active?.release();
  };
  const key = (next: KeyboardEvent) => {
    if (next.key !== "Escape" || !active) return;
    next.preventDefault();
    stop();
    active.cancel();
  };
  const stop = () => {
    handle.removeEventListener("pointermove", move);
    handle.removeEventListener("pointerup", up);
    handle.removeEventListener("pointercancel", up);
    window.removeEventListener("keydown", key, true);
    if (handle.hasPointerCapture(pointer))
      handle.releasePointerCapture(pointer);
  };
  handle.setPointerCapture(pointer);
  handle.addEventListener("pointermove", move);
  handle.addEventListener("pointerup", up);
  handle.addEventListener("pointercancel", up);
  window.addEventListener("keydown", key, true);
}

/**
 * Sidebar rows become drags once the pointer leaves the sidebar, so clicks
 * and the sidebar's own reorder drag are untouched until then.
 */
function useSidebarDrag(
  begin: (source: DragSource) => PaneDrag | undefined,
  conversation: (channelId: string) => PaneTarget | undefined,
  active: { current: PaneDrag | undefined },
) {
  const latest = useRef({ begin, conversation });
  latest.current = { begin, conversation };
  useEffect(() => {
    let pending:
      | {
          source: DragSource;
          sidebar: DOMRect;
          x: number;
          y: number;
          pointer: number;
        }
      | undefined;
    let dragging: PaneDrag | undefined;
    const down = (event: PointerEvent) => {
      if (
        event.button !== 0 ||
        active.current ||
        !(event.target instanceof Element)
      )
        return;
      const sidebar = event.target.closest(".shell-navigation");
      if (!sidebar) return;
      const source = rowSource(event.target, latest.current.conversation);
      if (!source) return;
      pending = {
        source,
        sidebar: sidebar.getBoundingClientRect(),
        x: event.clientX,
        y: event.clientY,
        pointer: event.pointerId,
      };
    };
    const move = (event: PointerEvent) => {
      if (!pending || event.pointerId !== pending.pointer) return;
      if (!dragging) {
        const { sidebar, x, y } = pending;
        const far = Math.hypot(event.clientX - x, event.clientY - y) >= 4;
        const outside =
          event.clientX < sidebar.left ||
          event.clientX > sidebar.right ||
          event.clientY < sidebar.top ||
          event.clientY > sidebar.bottom;
        if (!far || !outside) return;
        // Hand off from the sidebar's own reorder drag. Its pointer sensor
        // cancels on an Escape *code*; with no `key`, no shortcut matches it.
        document.dispatchEvent(
          new KeyboardEvent("keydown", { code: "Escape" }),
        );
        dragging = latest.current.begin(pending.source);
        if (!dragging) {
          pending = undefined;
          return;
        }
      }
      dragging.move(event.clientX, event.clientY);
    };
    const swallowClick = (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
    };
    const up = (event: PointerEvent) => {
      if (!pending || event.pointerId !== pending.pointer) return;
      pending = undefined;
      if (!dragging) return;
      const finished = dragging;
      dragging = undefined;
      window.addEventListener("click", swallowClick, {
        capture: true,
        once: true,
      });
      setTimeout(
        () => window.removeEventListener("click", swallowClick, true),
        0,
      );
      finished.release();
    };
    const cancel = () => {
      pending = undefined;
      dragging?.cancel();
      dragging = undefined;
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape" && dragging && event.isTrusted) {
        event.preventDefault();
        event.stopPropagation();
        cancel();
      }
    };
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("pointermove", move, true);
    document.addEventListener("pointerup", up, true);
    document.addEventListener("pointercancel", cancel, true);
    window.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("pointermove", move, true);
      document.removeEventListener("pointerup", up, true);
      document.removeEventListener("pointercancel", cancel, true);
      window.removeEventListener("keydown", key, true);
    };
  }, [active]);
}

/** Whether a pane sits at a width (its preferred one or a dragged one)
 * rather than filling. Sized panes write `--pane-width` while dragged. */
const isSized = (element: HTMLElement) =>
  element.hasAttribute("data-pane-pinned") ||
  element.dataset.paneFit === "reading";

/** Writes a dragged width on a pane's own element; nothing else reflows. */
function pinWidth(element: HTMLElement, width: number) {
  element.style.setProperty("--pane-width", `${Math.round(width)}px`);
  element.style.removeProperty("flex-grow");
  element.toggleAttribute("data-pane-pinned", true);
}

type ResizeDrag = {
  pointer: number;
  x: number;
  start: number;
  frame?: number | undefined;
  apply(dx: number): void;
  commit(dx: number): void;
};

/** Pointer plumbing shared by dividers and edge grips: one style write per
 * frame while dragging, one layout write on release. */
function useResizeDrag(
  begin: () => Omit<ResizeDrag, "pointer" | "x" | "start"> | undefined,
) {
  const drag = useRef<ResizeDrag | undefined>(undefined);
  const down = (event: ReactPointerEvent<HTMLHRElement>) => {
    if (event.button !== 0) return;
    const started = begin();
    if (!started) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    event.currentTarget.toggleAttribute("data-resizing", true);
    drag.current = {
      ...started,
      pointer: event.pointerId,
      x: event.clientX,
      start: event.clientX,
    };
  };
  const move = (event: ReactPointerEvent<HTMLHRElement>) => {
    const active = drag.current;
    if (!active || active.pointer !== event.pointerId) return;
    active.x = event.clientX;
    active.frame ??= requestAnimationFrame(() => {
      active.frame = undefined;
      active.apply(active.x - active.start);
    });
  };
  const up = (event: ReactPointerEvent<HTMLHRElement>) => {
    const active = drag.current;
    if (!active || active.pointer !== event.pointerId) return;
    if (active.frame !== undefined) cancelAnimationFrame(active.frame);
    drag.current = undefined;
    event.currentTarget.removeAttribute("data-resizing");
    active.commit(active.x - active.start);
  };
  return {
    onPointerDown: down,
    onPointerMove: move,
    onPointerUp: up,
    onPointerCancel: up,
  };
}

const paneElement = (row: { current: HTMLDivElement | null }, id: string) =>
  row.current?.querySelector<HTMLElement>(
    `:scope > [data-pane="${CSS.escape(id)}"]`,
  ) ?? undefined;

/** Between two panes. Two filling panes trade flex shares; a pane at a
 * width (fitted or dragged) takes the pixels instead, so it can widen past
 * its fitted size. Double-click evens shares and returns widths to fitted. */
function PaneDivider({
  store,
  row,
  left,
  right,
  minWidth,
  order,
  value,
}: {
  value: number;
  store: LayoutStore;
  row: { current: HTMLDivElement | null };
  left: string;
  right: string;
  minWidth: number;
  order: number;
}) {
  const plan = () => {
    const leftElement = paneElement(row, left);
    const rightElement = paneElement(row, right);
    const layout = store.get();
    const index = layout.panes.findIndex((pane) => pane.id === left);
    if (!leftElement || !rightElement || index < 0) return undefined;
    const leftWidth = leftElement.offsetWidth;
    const rightWidth = rightElement.offsetWidth;
    const pair = leftWidth + rightWidth;
    if (!isSized(leftElement) && !isSized(rightElement)) {
      const shares = [...layout.shares];
      const sharesAt = (dx: number) =>
        resizePair(shares, index, leftWidth + dx, pair, minWidth);
      return {
        apply(dx: number) {
          const next = sharesAt(dx);
          leftElement.style.flexGrow = String(next[index]);
          rightElement.style.flexGrow = String(next[index + 1]);
        },
        commit(dx: number) {
          const next = sharesAt(dx);
          store.set((current) => ({ ...current, shares: next }));
        },
      };
    }
    const sizedLeft = isSized(leftElement);
    const sizedRight = isSized(rightElement);
    // Both sized: the pair keeps its total. One sized: the filling one takes up the rest.
    const clampDx = (dx: number) =>
      Math.min(rightWidth - minWidth, Math.max(minWidth - leftWidth, dx));
    return {
      apply(dx: number) {
        const d = clampDx(dx);
        if (sizedLeft) pinWidth(leftElement, leftWidth + d);
        if (sizedRight) pinWidth(rightElement, rightWidth - d);
      },
      commit(dx: number) {
        const d = clampDx(dx);
        store.set((current) =>
          setWidths(current, {
            ...(sizedLeft ? { [left]: leftWidth + d } : {}),
            ...(sizedRight ? { [right]: rightWidth - d } : {}),
          }),
        );
      },
    };
  };
  const handlers = useResizeDrag(plan);
  const key = (event: ReactKeyboardEvent<HTMLHRElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    plan()?.commit(event.key === "ArrowLeft" ? -24 : 24);
  };
  return (
    <hr
      aria-orientation="vertical"
      aria-label="Resize panes"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={value}
      data-tooltip="Drag to resize · Double-click to fit"
      tabIndex={0}
      className={handleStyles.handle}
      style={{ order }}
      {...handlers}
      onDoubleClick={() => store.set(evenShares(store.get()))}
      onKeyDown={key}
    />
  );
}

/** The group's outer edge. The group sits centred, so the edge pane grows by
 * twice the pointer's travel and both edges move apart from the centre.
 * Double-click returns that pane to its fitted width. */
function PaneEdge({
  store,
  row,
  pane,
  side,
  minWidth,
}: {
  store: LayoutStore;
  row: { current: HTMLDivElement | null };
  pane: string;
  side: "start" | "end";
  minWidth: number;
}) {
  const direction = side === "end" ? 2 : -2;
  const plan = () => {
    const element = paneElement(row, pane);
    const rowWidth = row.current?.clientWidth ?? 0;
    if (!element || !rowWidth) return undefined;
    const width = element.offsetWidth;
    // Other panes keep their widths, so this one can take what's left.
    const siblings = [
      ...(row.current?.querySelectorAll<HTMLElement>(
        ":scope > [data-pane]:not([hidden])",
      ) ?? []),
    ].filter((item) => item !== element);
    const gap =
      Number.parseFloat(getComputedStyle(row.current as Element).columnGap) ||
      0;
    const others = siblings.reduce(
      (sum, item) => sum + item.offsetWidth + gap,
      0,
    );
    const room = Math.max(minWidth, rowWidth - others);
    const widthAt = (dx: number) =>
      Math.min(room, Math.max(minWidth, width + dx * direction));
    return {
      apply: (dx: number) => pinWidth(element, widthAt(dx)),
      commit: (dx: number) =>
        store.set((current) => setWidths(current, { [pane]: widthAt(dx) })),
    };
  };
  const handlers = useResizeDrag(plan);
  const key = (event: ReactKeyboardEvent<HTMLHRElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const step =
      (event.key === "ArrowRight" ? 12 : -12) * (side === "end" ? 1 : -1);
    plan()?.commit(step);
  };
  return (
    <hr
      aria-orientation="vertical"
      aria-label={
        side === "end"
          ? "Resize from the right edge"
          : "Resize from the left edge"
      }
      data-tooltip="Drag to resize · Double-click to fit"
      tabIndex={0}
      className={`${handleStyles.handle} ${styles.edge}`}
      style={{ order: side === "end" ? 1000 : -1000 }}
      {...handlers}
      onDoubleClick={() =>
        store.set((current) => setWidths(current, { [pane]: undefined }))
      }
      onKeyDown={key}
    />
  );
}

function PaneBar({
  pane,
  title,
  layout,
  hidden,
  canOpenBeside,
  pages,
  relay,
  targetOf,
  onDrag,
  onOpenBeside,
  onPopOut,
  onMove,
  onClose,
  onShow,
}: {
  pane: Pane;
  title: ReactNode;
  layout: Layout;
  hidden: readonly Pane[];
  canOpenBeside: boolean;
  pages: PagesReader;
  relay: RelayData;
  targetOf(pane: Pane): PaneTarget | undefined;
  onDrag(event: ReactPointerEvent<HTMLElement>): void;
  onOpenBeside(): void;
  onPopOut(): void;
  onMove(step: -1 | 1): void;
  onClose(): void;
  onShow(id: string): void;
}) {
  const index = layout.panes.findIndex((item) => item.id === pane.id);
  return (
    <header className={styles.bar} onPointerDown={onDrag}>
      <span className={styles.title} data-pane-title="">
        {title}
      </span>
      <MenuRoot>
        <MenuTrigger
          render={
            <IconButton
              hint="familiar"
              size="sm"
              aria-label="Pane actions"
              title="Pane actions"
              icon={<DotsThreeIcon size="1rem" aria-hidden="true" />}
            />
          }
        />
        <MenuPopup size="default" align="end">
          <MenuItem disabled={!canOpenBeside} onClick={onOpenBeside}>
            Open beside
          </MenuItem>
          <MenuItem onClick={onPopOut}>Open in new window</MenuItem>
          <MenuSeparator />
          <MenuItem disabled={index <= 0} onClick={() => onMove(-1)}>
            Move left
          </MenuItem>
          <MenuItem
            disabled={index >= layout.panes.length - 1}
            onClick={() => onMove(1)}
          >
            Move right
          </MenuItem>
          <MenuSeparator />
          <MenuItem onClick={onClose}>Close pane</MenuItem>
          {hidden.length > 0 && (
            <>
              <MenuSeparator />
              <MenuGroupLabel>Hidden panes</MenuGroupLabel>
              {hidden.map((item) => (
                <MenuItem key={item.id} onClick={() => onShow(item.id)}>
                  <PaneTitle
                    target={targetOf(item)}
                    pages={pages}
                    relay={relay}
                  />
                </MenuItem>
              ))}
            </>
          )}
        </MenuPopup>
      </MenuRoot>
    </header>
  );
}

function PoppedPane({
  item,
  pages,
  relay,
  onReturn,
}: {
  item: PoppedPane;
  pages: PagesReader;
  relay: RelayData;
  onReturn(): void;
}) {
  const [target, setTarget] = useState(item.target);
  return (
    <div className={styles.window}>
      <section className={styles.pane} data-pane="window">
        <header className={styles.bar}>
          <span className={styles.title} data-pane-title="">
            <PaneTitle target={target} pages={pages} relay={relay} />
          </span>
          <MenuRoot>
            <MenuTrigger
              render={
                <IconButton
                  hint="familiar"
                  size="sm"
                  aria-label="Window actions"
                  title="Window actions"
                  icon={<DotsThreeIcon size="1rem" aria-hidden="true" />}
                />
              }
            />
            <MenuPopup size="default" align="end">
              <MenuItem onClick={onReturn}>Move to main window</MenuItem>
              <MenuItem onClick={item.close}>Close window</MenuItem>
            </MenuPopup>
          </MenuRoot>
        </header>
        <div className={styles.body}>
          <Panel as="div" flat joined>
            {/* Its window's keys never reach the main window's shortcuts. */}
            <PanelFrame scope={undefined}>
              <PaneFocusedProvider value={false}>
                <ExtraPaneContent
                  target={target}
                  pages={pages}
                  onTarget={setTarget}
                  registerNavigation={noRegister}
                />
              </PaneFocusedProvider>
            </PanelFrame>
          </Panel>
        </div>
      </section>
    </div>
  );
}
const noRegister = () => {};

function PaneTitle({
  target,
  pages,
  relay,
}: {
  target: PaneTarget | undefined;
  pages: PagesReader;
  relay: RelayData;
}) {
  const registered = useSyncExternalStore(pages.subscribe, pages.snapshot);
  if (!target) return <>Pane</>;
  if (target.kind === "conversation")
    return <ConversationTitle relay={relay} channelId={target.channelId} />;
  return <>{pageForTarget(registered, target)?.title ?? "Page"}</>;
}

function ConversationTitle({
  relay,
  channelId,
}: {
  relay: RelayData;
  channelId: string;
}) {
  const connection = useRelayConnection(relay);
  const channels = connection.session?.channels;
  return channels ? (
    <ListedTitle channels={channels} channelId={channelId} />
  ) : (
    <>Conversation</>
  );
}
function ListedTitle({
  channels,
  channelId,
}: {
  channels: Parameters<typeof useHeaderChannel>[0];
  channelId: string;
}) {
  const name = useHeaderChannel(
    channels,
    channelId,
    (channel) => channel?.name,
  );
  return <>{name || "Direct message"}</>;
}
