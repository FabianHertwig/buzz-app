import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { Panels, RegisteredPanel } from "../../features/panels/service";

const noPanels: readonly RegisteredPanel[] = [];
type Opened = {
  id: string;
  panel: RegisteredPanel;
  target: string;
  trigger?: HTMLElement | undefined;
};
export function usePanelLauncher(panels: Panels, ready: boolean) {
  const available = useSyncExternalStore(
    panels.subscribe,
    panels.snapshot,
    panels.snapshot,
  );
  const [opened, setOpened] = useState<Opened>();
  const panelRef = useRef<HTMLElement>(null);
  // Exact installation object, not just key/revision: same-revision re-enable is new intent.
  const selected =
    ready && opened && available.includes(opened.panel) ? opened : undefined;
  useEffect(() => {
    if (opened && !selected) setOpened(undefined);
  }, [opened, selected]);
  // A request naming no conversation opens beside whichever page is shown.
  useEffect(() => {
    if (!ready) return;
    return panels.handleOpenRequests(({ target, channelId }) => {
      const panel = channelId === "" ? panels.resolve(target) : undefined;
      if (!panel) return false;
      const focused = document.activeElement;
      const trigger =
        focused instanceof HTMLElement && focused !== document.body
          ? focused
          : undefined;
      setOpened((current) => ({
        // The same target again keeps what is open, and its state.
        id:
          current?.panel === panel && current.target === target
            ? current.id
            : crypto.randomUUID(),
        panel,
        target,
        trigger: panelRef.current?.contains(focused)
          ? current?.trigger
          : trigger,
      }));
      return true;
    });
  }, [panels, ready]);
  const previous = useRef<Opened>(undefined);
  useEffect(() => {
    const before = previous.current;
    previous.current = opened;
    // Focus after the menu's event handling, including first-open fallback bodies.
    // Preserve focus when the panel's content has already claimed it.
    const card = panelRef.current;
    if (
      opened &&
      before !== opened &&
      card &&
      !card.contains(document.activeElement)
    )
      card.focus();
    if (
      before &&
      !opened &&
      panels.snapshot().includes(before.panel) &&
      before.trigger?.isConnected
    )
      before.trigger.focus();
  }, [opened, panels]);
  // Stable, so the shell's launchers render only when what they show changes.
  const launch = useCallback(
    (panel: RegisteredPanel, trigger: HTMLButtonElement) => {
      const { launcher } = panel;
      if (ready && launcher && panels.snapshot().includes(panel))
        setOpened((current) =>
          current?.panel === panel
            ? undefined
            : {
                id: crypto.randomUUID(),
                panel,
                target: launcher.target,
                trigger,
              },
        );
    },
    [panels, ready],
  );
  // Bind to this opening, not merely this panel: reopening gets a new lifetime.
  const close = useCallback(
    () => setOpened((current) => (current === opened ? undefined : current)),
    [opened],
  );
  return {
    panelRef,
    available: ready ? available : noPanels,
    selected: selected?.panel,
    target: selected?.target,
    openingId: selected?.id,
    opening: selected ? opened : undefined,
    launch,
    close,
  };
}
