import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  createNavigationController,
  type Navigation,
} from "../navigation/controller";
import { createMemoryHistory } from "../navigation/history";
import { createNavigationHost } from "../navigation/service";
import { targetKey, withoutJoin } from "../navigation/targets";
import { PageView } from "../pages/PageView";
import type { PagesReader, RegisteredPage } from "../pages/service";
import { isPaneTarget, type PaneTarget } from "./model";

/** The navigator for the pane a component renders in. The main pane gets the
 * app's own; an extra pane gets its own history, so what it opens stays in it. */
const PaneNavigatorContext = createContext<Navigation | undefined>(undefined);
export function usePaneNavigator() {
  return useContext(PaneNavigatorContext);
}
export function PaneNavigatorProvider({
  navigation,
  children,
}: {
  navigation: Navigation;
  children: ReactNode;
}) {
  return (
    <PaneNavigatorContext.Provider value={navigation}>
      {children}
    </PaneNavigatorContext.Provider>
  );
}

/** Whether this pane has focus. App-wide slots a page publishes to (Escape
 * marks read, archive, the focused conversation) follow the focused pane
 * only, so two panes never both answer one key. True outside a pane row. */
const PaneFocusedContext = createContext(true);
export const PaneFocusedProvider = PaneFocusedContext.Provider;
export function usePaneFocused() {
  return useContext(PaneFocusedContext);
}

const CONVERSATIONS_PAGE = "buzz.channels/channels";
export function pageForTarget(
  pages: readonly RegisteredPage[],
  target: PaneTarget,
) {
  const key =
    target.kind === "page"
      ? `${target.pluginId}/${target.pageId}`
      : CONVERSATIONS_PAGE;
  return pages.find((page) => page.key === key);
}

type Host = ReturnType<typeof createNavigationHost>;
const alwaysValid = { valid: () => true, subscribe: () => () => {} };

/**
 * An extra pane: the registered page for its target, with its own navigation
 * host built the same way as the main view's. `onTarget` hears where the
 * pane's own navigation went, so the layout saves it; a new `target` from the
 * layout (a drop onto this pane) opens there.
 */
export function ExtraPaneContent({
  target,
  pages,
  onTarget,
  registerNavigation,
}: {
  target: PaneTarget;
  pages: PagesReader;
  onTarget(target: PaneTarget): void;
  registerNavigation(navigation: Navigation | undefined): void;
}) {
  const [host, setHost] = useState<Host>();
  const initial = useRef(target);
  useEffect(() => {
    const created = createNavigationHost(
      createNavigationController(createMemoryHistory(initial.current)),
      window,
    );
    setHost(created);
    return () => {
      setHost(undefined);
      created.dispose();
    };
  }, []);
  useEffect(() => {
    registerNavigation(host?.navigation);
    return () => registerNavigation(undefined);
  }, [host, registerNavigation]);
  return host ? (
    <HostedPane host={host} target={target} pages={pages} onTarget={onTarget} />
  ) : null;
}

const noSnapshot = () => undefined;
const noSubscribe = () => () => {};
function HostedPane({
  host,
  target,
  pages,
  onTarget,
}: {
  host: Host;
  target: PaneTarget;
  pages: PagesReader;
  onTarget(target: PaneTarget): void;
}) {
  const snapshot = useSyncExternalStore(
    host.navigation.subscribe ?? noSubscribe,
    host.navigation.snapshot ?? noSnapshot,
  );
  const registered = useSyncExternalStore(pages.subscribe, pages.snapshot);
  const attempt = snapshot.attempt;
  const shown = withoutJoin(attempt.address ?? attempt.entry.target);
  const shownKey = targetKey(shown);
  // A drop onto this pane opens its target here.
  const wanted = targetKey(target);
  const reported = useRef(shownKey);
  useEffect(() => {
    if (wanted === reported.current) return;
    reported.current = wanted;
    void host.navigation.open(target);
  }, [host, target, wanted]);
  // The pane's own navigation is where the layout saves it.
  const report = useRef(onTarget);
  report.current = onTarget;
  useEffect(() => {
    if (!isPaneTarget(shown) || shownKey === reported.current) return;
    reported.current = shownKey;
    report.current(shown);
  }, [shown, shownKey]);
  const [request, setRequest] = useState<ReturnType<Host["request"]>>();
  useLayoutEffect(() => {
    const presentation = host.request(attempt, alwaysValid);
    setRequest(presentation);
    return () => presentation.dispose();
  }, [host, attempt]);
  const page = isPaneTarget(shown)
    ? pageForTarget(registered, shown)
    : undefined;
  if (!page)
    return (
      <div role="status" className="notice">
        This can’t open in a pane.
      </div>
    );
  return (
    <PaneNavigatorProvider navigation={host.navigation}>
      {request && <PageView page={page} navigation={request.request} />}
    </PaneNavigatorProvider>
  );
}
