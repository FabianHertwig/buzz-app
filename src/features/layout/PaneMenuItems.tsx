import { MenuItem, MenuSeparator } from "../../shared/design-system/ui/Menu";
import { conversationTarget } from "../channel-navigation/routes";
import { isPaneTarget } from "./model";
import { usePaneActions } from "./PaneRow";

/** Open a sidebar conversation beside the focused pane or in a new window,
 * for people who don't drag. Nothing renders outside a pane row. */
export function PaneMenuItems({
  scope,
  channelId,
}: {
  scope: string;
  channelId: string;
}) {
  const actions = usePaneActions();
  if (!actions) return null;
  let target: ReturnType<typeof conversationTarget>;
  try {
    target = conversationTarget(scope, channelId);
  } catch {
    return null;
  }
  if (!isPaneTarget(target)) return null;
  const pane = target;
  return (
    <>
      <MenuItem
        disabled={!actions.canOpenBeside}
        onClick={() => actions.openBeside(pane)}
      >
        Open beside
      </MenuItem>
      <MenuItem onClick={() => actions.openInWindow(pane)}>
        Open in new window
      </MenuItem>
      <MenuSeparator />
    </>
  );
}
