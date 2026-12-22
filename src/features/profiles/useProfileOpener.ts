import { useCallback, useSyncExternalStore } from "react";
import type { Panels } from "../panels/service";
import { profileTarget } from "./target";

/** Opens someone's profile in the side pane from a page that shows no
 * conversation, such as New message. The opener is undefined while no panel
 * shows that profile, so its control can be left out. `trigger` is the
 * control chosen, where focus returns when the pane closes. */
export function useProfileOpener(
  panels: Pick<Panels, "resolve" | "requestOpen" | "snapshot" | "subscribe">,
) {
  const available = useSyncExternalStore(panels.subscribe, panels.snapshot);
  // biome-ignore lint/correctness/useExhaustiveDependencies: resolve reads the availability `available` subscribes to.
  return useCallback(
    (pubkey: string, agent: boolean) => {
      const target = profileTarget(pubkey, { agent });
      if (!target || !panels.resolve(target)) return undefined;
      return (trigger: HTMLElement) => {
        // WebKit leaves a clicked button unfocused; the pane returns focus to
        // what held it.
        trigger.focus();
        return panels.requestOpen({ target, channelId: "" });
      };
    },
    [panels, available],
  );
}
