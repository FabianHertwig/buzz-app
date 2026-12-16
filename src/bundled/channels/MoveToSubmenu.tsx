import { useSyncExternalStore } from "react";
import type { RelaySession } from "../../features/relay/session";
import { orderedWorkspaces } from "../../features/relay/sidebar-preferences";
import {
  MenuIcon,
  MenuItem,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSubmenu,
  MenuSubmenuPopup,
  MenuSubmenuTrigger,
} from "../../shared/design-system/ui/Menu";
import {
  Cube3dSphereIcon,
  MinusIcon,
  PlusIcon,
} from "../../shared/design-system/icons";
import { SidebarGroupIcon } from "./SidebarGroupIcon";
import { SidebarStarIcon } from "./SidebarStarIcon";

// The sidebar's own section keys, so a workspace id can never read as Favorites.
const FAVORITES = "starred";
const GROUP = "group:";
const groupKey = (id: string) => `${GROUP}${id}`;

/**
 * The one "Move to" submenu for a conversation, in every menu that files it.
 * Favorites and workspaces are exclusive placements; the fill marks where the
 * chat visibly is. The overflow home has no row: "Remove from" is the way out.
 */
export function MoveToSubmenu({
  session,
  channelId,
  channelName,
  onStar,
  onAssign,
  onCreate,
  closeOnClick = true,
  finalFocus,
}: {
  session: RelaySession;
  channelId: string;
  channelName: string;
  onStar(starred: boolean): void;
  /** Without a section id, the conversation returns to its home section. */
  onAssign(sectionId?: string): void;
  onCreate(): void;
  /** Hosts that relocate the row and restore focus themselves keep it open. */
  closeOnClick?: boolean;
  finalFocus?: false;
}) {
  const preferences = session.sidebarPreferences;
  const snapshot = useSyncExternalStore(
    preferences.subscribe,
    preferences.snapshot,
    preferences.snapshot,
  );
  const data = snapshot.data;
  // Workspaces read in the sidebar's own order, never a second ordering.
  const workspaces = orderedWorkspaces(data);
  const starred = !!data?.starred.includes(channelId);
  const placementWritable =
    preferences.writable && preferences.starWritable && !!data;
  // The menu describes where the chat visibly is: a favorite shows in
  // Favorites, so no workspace is current and picking any one moves it there.
  const assigned = workspaces.find(
    (group) => group.id === data?.assignments?.[channelId],
  );
  const current = starred ? undefined : assigned;
  // Unstarring alone clears the saved workspace, so a favorite that has one
  // leaves Favorites through the same move as picking that workspace. While
  // placement is read-only (a pending migration), unstar keeps it instead.
  const returning = starred && placementWritable ? assigned : undefined;
  return (
    <MenuSubmenu>
      <MenuSubmenuTrigger disabled={!preferences.starWritable || !data}>
        <MenuIcon>
          <Cube3dSphereIcon size={14} />
        </MenuIcon>
        Move to
      </MenuSubmenuTrigger>
      <MenuSubmenuPopup
        aria-label={`Move ${channelName} to workspace`}
        {...(finalFocus === false ? { finalFocus } : {})}
      >
        <MenuRadioGroup
          value={starred ? FAVORITES : current ? groupKey(current.id) : ""}
          onValueChange={(value: string) => {
            if (value === FAVORITES) {
              if (!starred) onStar(true);
              return;
            }
            const sectionId = value.slice(GROUP.length);
            if (starred || sectionId !== current?.id) onAssign(sectionId);
          }}
        >
          <MenuRadioItem
            value={FAVORITES}
            selection="highlight"
            closeOnClick={closeOnClick}
            disabled={!preferences.starWritable || !data}
          >
            <MenuIcon>
              <SidebarStarIcon />
            </MenuIcon>
            Favorites
          </MenuRadioItem>
          <MenuSeparator />
          {workspaces.map((group) => (
            <MenuRadioItem
              key={group.id}
              value={groupKey(group.id)}
              selection="highlight"
              closeOnClick={closeOnClick}
              disabled={!placementWritable}
            >
              <MenuIcon>
                {group.icon ? (
                  <SidebarGroupIcon icon={group.icon} session={session} />
                ) : (
                  <Cube3dSphereIcon size={14} />
                )}
              </MenuIcon>
              {group.name}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
        {workspaces.length > 0 && <MenuSeparator />}
        <MenuItem
          disabled={!preferences.sectionCreationWritable}
          onClick={onCreate}
        >
          <MenuIcon>
            <PlusIcon size={14} />
          </MenuIcon>
          Create new…
        </MenuItem>
        {(starred || current) && (
          <MenuItem
            closeOnClick={closeOnClick}
            disabled={
              starred && !returning
                ? !preferences.starWritable
                : !placementWritable
            }
            onClick={() =>
              returning
                ? onAssign(returning.id)
                : starred
                  ? onStar(false)
                  : onAssign()
            }
          >
            <MenuIcon>
              <MinusIcon size={14} />
            </MenuIcon>
            Remove from {starred ? "Favorites" : current?.name}
          </MenuItem>
        )}
      </MenuSubmenuPopup>
    </MenuSubmenu>
  );
}
