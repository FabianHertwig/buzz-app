import { createContext, useContext } from "react";

/** What the composer's folded tool menu gives the controls drawn inside it:
 * the control a follow-up popup opens from and returns focus to (the menu's
 * button), and a hold that keeps the toolbar's fold as it is until released,
 * so a popup opened from a row isn't left without its anchor. */
export type ComposerMenuHost = Readonly<{
  anchor(): HTMLElement | null;
  hold(): () => void;
}>;

export const ComposerMenuContext = createContext<ComposerMenuHost | null>(null);

/** The menu a control is drawn in, or null on the toolbar. */
export const useComposerMenu = () => useContext(ComposerMenuContext);
