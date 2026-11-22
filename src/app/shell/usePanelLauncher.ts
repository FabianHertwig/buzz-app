import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Panels, RegisteredPanel } from "../../features/panels/service";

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
  // Shell-level panel requests (channelId === "") open in the companion slot
  // beside whatever page is currently active.
  useEffect(() => {
    if (!ready) return;
    return panels.handleOpenRequests(({ target, channelId, trigger }) => {
      if (channelId !== "") return false;
      const panel = panels.resolve(target);
      if (!panel) return false;
      const opener =
        trigger ??
        (document.activeElement instanceof HTMLElement &&
        document.activeElement !== document.body &&
        !document.activeElement.closest('[role="dialog"], [role="menu"]')
          ? document.activeElement
          : undefined);
      setOpened((current) => ({
        id:
          current?.panel === panel && current.target === target
            ? current.id
            : crypto.randomUUID(),
        panel,
        target,
        trigger:
          opener && panelRef.current?.contains(opener)
            ? current?.trigger
            : opener,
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
  return {
    panelRef,
    available: ready ? available : [],
    selected: selected?.panel,
    target: selected?.target,
    openingId: selected?.id,
    opening: selected ? opened : undefined,
    launch(panel: RegisteredPanel, trigger: HTMLButtonElement) {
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
    close() {
      // Bind to this opening, not merely this panel: reopening gets a new lifetime.
      setOpened((current) => (current === opened ? undefined : current));
    },
  };
}
