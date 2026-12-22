import {
  createContext,
  useContext,
  useEffectEvent,
  useLayoutEffect,
  useState,
} from "react";

type DialogTarget = () => HTMLElement | false;

/** When a host presses a control for a plugin, the dialog it opens can
 * return to the same action even if the control has moved by close. */
export const PluginDialogFocus = createContext<
  (() => DialogTarget | undefined) | undefined
>(undefined);

export function usePluginDialogFocus(open: boolean) {
  const origin = useContext(PluginDialogFocus);
  const [finalFocus, setFinalFocus] = useState<DialogTarget>();
  // Only the opening press owns focus return. Keep it through the close
  // animation and leave ordinary dialogs to the host's default.
  const remember = useEffectEvent(() => {
    if (!origin) return;
    const target = origin();
    setFinalFocus(() => target);
  });
  useLayoutEffect(() => {
    if (open) remember();
  }, [open]);
  return finalFocus;
}
