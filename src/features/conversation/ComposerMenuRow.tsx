import {
  MenuIcon,
  MenuItem,
  MenuSubmenu,
  MenuSubmenuPopup,
  MenuSubmenuTrigger,
  MenuTrailing,
} from "../../shared/design-system/ui/Menu";
import type { ComposerMenuRowProps } from "./contracts";

/** One row of the composer's tool menu, as a plugin's `menuComponent` asks
 * for it through `Row`; see `ComposerTool.menuComponent`. */
export function ComposerMenuRow({
  label,
  icon,
  detail,
  disabled,
  onSelect,
  submenu,
}: ComposerMenuRowProps) {
  const content = (
    <>
      {icon !== undefined && <MenuIcon>{icon}</MenuIcon>}
      {label}
      {detail && <MenuTrailing value>{detail}</MenuTrailing>}
    </>
  );
  if (submenu !== undefined)
    return (
      <MenuSubmenu>
        <MenuSubmenuTrigger label={label} disabled={disabled === true}>
          {content}
        </MenuSubmenuTrigger>
        <MenuSubmenuPopup aria-label={label}>{submenu}</MenuSubmenuPopup>
      </MenuSubmenu>
    );
  return (
    <MenuItem
      label={label}
      disabled={disabled === true}
      onClick={(event) => {
        const keyboard = event.detail === 0;
        // The menu hands focus back to its button first, then the row acts.
        requestAnimationFrame(() => {
          try {
            onSelect?.({ keyboard });
          } catch (error) {
            console.error(`Composer menu row "${label}" failed`, error);
          }
        });
      }}
    >
      {content}
    </MenuItem>
  );
}
