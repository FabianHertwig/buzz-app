import { createContext, useSyncExternalStore } from "react";

/** Names the message list a row is drawn in. A message shown in two lists, such
 * as a channel and its open thread, resizes its cards in each on its own.
 * Outside a list, cards keep their starting size. */
export const RailView = createContext<string | undefined>(undefined);

// The cards the viewer has switched from their starting size, for the session:
// the state survives the row scrolling away, but nothing is saved.
const resized = new Set<string>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** Whether the viewer has switched `card` from its starting size. */
export function useResized(card: string | undefined) {
  const read = () => !!card && resized.has(card);
  return useSyncExternalStore(subscribe, read, read);
}

function flip(card: string) {
  if (!resized.delete(card)) resized.add(card);
  for (const listener of listeners) listener();
}

// The card the viewer is clicking, until the click's task ends.
let clicking: string | undefined;

/** Notes the viewer's own click in `card`: a plugin's `dispatchEvent` is never
 * trusted, so a card can't resize itself. Activating a button from the
 * keyboard clicks it too. The click's handlers, and the promises they settle at
 * once, run before the timeout clears it. */
export function noteClick(card: string, event: Pick<Event, "isTrusted">) {
  if (!event.isTrusted) return;
  clicking = card;
  setTimeout(() => {
    if (clicking === card) clicking = undefined;
  });
}

/** Switches `card` to its other size, only while the viewer is clicking in it,
 * so a card can't grow when its content loads. */
export function resizeByClick(card: string) {
  if (clicking !== card) return false;
  flip(card);
  return true;
}
