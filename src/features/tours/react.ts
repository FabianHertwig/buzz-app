import {
  type RefObject,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";
import {
  activeModal,
  observeOverlays,
} from "../../shared/design-system/overlayLayer";
import type { Tours } from "./service";

const never = () => () => {};

/**
 * Whether it's this declared tour's turn to show. It asks for a turn while
 * `ready`, and steps aside while a modal is open. Without the tours service it
 * never gets one. Call `tours.end(key)` when the person finishes or closes it.
 */
export function useTourTurn(
  tours: Tours | undefined,
  key: string,
  ready = true,
) {
  useEffect(() => {
    if (!tours || !ready) return;
    return tours.request(key);
  }, [tours, key, ready]);
  const turn = useSyncExternalStore(
    tours?.subscribe ?? never,
    () => tours?.current() === key,
  );
  // Watching overlays reads the whole document on every change anywhere in
  // it, so only a tour that has its turn watches.
  const modal = useSyncExternalStore(
    turn ? observeOverlays : never,
    () => turn && !!activeModal(document),
  );
  return turn && !modal;
}

/** A tour can't follow its anchor into a hidden tab or behind a sheet.
 * Watch only the anchor and its ancestors while there's a tour to show. */
export function useOnScreen(
  ref: RefObject<HTMLElement | null>,
  ready: boolean,
) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (!ready || !element) {
      setShown(false);
      return;
    }
    const check = () => setShown(!element.closest("[hidden], [inert]"));
    check();
    const observer = new MutationObserver(check);
    for (
      let node: HTMLElement | null = element;
      node;
      node = node.parentElement
    )
      observer.observe(node, { attributeFilter: ["hidden", "inert"] });
    return () => observer.disconnect();
  }, [ref, ready]);
  return ready && shown;
}
