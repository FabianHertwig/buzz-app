import { useSyncExternalStore } from "react";
import { ArrowUpRightIcon } from "../../shared/design-system/icons";
import {
  MenuIcon,
  MenuItem,
  MenuSeparator,
} from "../../shared/design-system/ui/Menu";
import type { Panels, RegisteredPanel } from "../panels/service";
import { ContributionBoundary } from "./ContributionBoundary";

export function LinkPanelMenuItem({
  panels,
  url,
  canOpenLink,
  onOpen,
}: {
  panels: Pick<Panels, "resolve" | "subscribe">;
  url: string;
  canOpenLink?: ((url: string) => boolean) | undefined;
  onOpen(panel: RegisteredPanel): void;
}) {
  const snapshot = () => panels.resolve(url);
  const panel = useSyncExternalStore(panels.subscribe, snapshot, snapshot);
  const action = panel?.linkMenu;
  if (!panel || !action || !canOpenLink?.(url)) return null;
  const Icon = action.icon;
  return (
    <>
      <MenuSeparator />
      <MenuItem onClick={() => onOpen(panel)}>
        <MenuIcon>
          {Icon ? (
            <ContributionBoundary
              fallback={<ArrowUpRightIcon size={16} />}
              resetIdentity={Icon}
            >
              <Icon />
            </ContributionBoundary>
          ) : (
            <ArrowUpRightIcon size={16} />
          )}
        </MenuIcon>
        {action.label}
      </MenuItem>
    </>
  );
}
