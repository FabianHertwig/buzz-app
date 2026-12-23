import type { ReactNode } from "react";
import {
  MenuItem,
  useValueAtMenuOpen,
} from "../../shared/design-system/ui/Menu";

type MenuAction = Readonly<{ id: string; label: string }>;

/** The offered action a saved menu item stands for. A new label is a different
 * action, so the item a person aimed at never runs something else. */
export const offeredAction = <Action extends MenuAction>(
  actions: readonly Action[] | undefined,
  { id, label }: MenuAction,
) => actions?.find((action) => action.id === id && action.label === label);

/** Actions that can be withdrawn while their menu is open. The menu keeps the
 * items it opened with, so the next click or key press can't land on a
 * neighbor that moved. A withdrawn item is unavailable until it's offered again. */
export function HeldMenuActions<Action extends MenuAction>({
  actions,
  children,
}: {
  actions: readonly Action[] | undefined;
  children(
    /** What to draw. */
    saved: Action,
    /** What to run; absent once withdrawn. */
    offered: Action | undefined,
  ): ReactNode;
}) {
  return useValueAtMenuOpen(actions)?.map((saved) =>
    children(saved, offeredAction(actions, saved)),
  );
}

/** A header control's item in the Actions menu, held the same way. */
export function HeldHeaderAction({
  action,
}: {
  action: Readonly<{ label: string; onActivate(): void }> | undefined;
}) {
  const saved = useValueAtMenuOpen(action);
  if (!saved) return null;
  const offered = action?.label === saved.label ? action : undefined;
  return (
    <MenuItem disabled={!offered} onClick={() => offered?.onActivate()}>
      {saved.label}
    </MenuItem>
  );
}
