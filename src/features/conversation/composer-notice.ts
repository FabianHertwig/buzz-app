import { createContext, useContext } from "react";

/** The composer's notice, for a failure of a control it draws. The notice
 * outlasts the control, which a fold can move between the toolbar and the
 * menu at any time. */
export type ComposerNotice = Readonly<{
  show(message: string): void;
  /** Takes back what `show` last put up, leaving any other notice. */
  clear(): void;
}>;

export const ComposerNoticeContext = createContext<ComposerNotice | null>(null);

/** The notice of the composer a control is drawn in, or null outside one. */
export const useComposerNotice = () => useContext(ComposerNoticeContext);
