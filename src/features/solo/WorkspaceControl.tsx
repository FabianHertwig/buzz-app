import { useSoloNavigation } from "../channel-navigation/solo-navigation-react";
import { prepareSoloMove } from "../channel-navigation/solo-navigation";
import { useEffect, useState } from "react";
import type { RelaySession } from "../relay/session";
import { orderedWorkspaces } from "../relay/sidebar-preferences";
import {
  CaretDownIcon,
  Cube3dSphereIcon,
} from "../../shared/design-system/icons";
import { Button } from "../../shared/design-system/ui/Button";
import {
  MenuIcon,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRoot,
  MenuSubmenu,
  MenuSubmenuPopup,
  MenuSubmenuTrigger,
  MenuTrailing,
  MenuTrigger,
} from "../../shared/design-system/ui/Menu";
import { useComposerMenu } from "../conversation/composer-menu";
import { useComposerNotice } from "../conversation/composer-notice";
import styles from "./WorkspaceControl.module.css";
import { useRegionWorkspace } from "./chat-workspace";

export function WorkspaceControl({
  session,
  value,
  onChange,
  channelId,
  disabled = false,
}: {
  session: RelaySession;
  value?: string | undefined;
  onChange?: ((projectId: string) => void) | undefined;
  channelId?: string | undefined;
  disabled?: boolean;
}) {
  const regions = useSoloNavigation(session);
  // A region's chat is filed by its region, when the region offers that.
  const filed = useRegionWorkspace(session, channelId);
  const [snapshot, setSnapshot] = useState(() =>
    session.sidebarPreferences.snapshot(),
  );
  useEffect(() => {
    const subscribe = session.sidebarPreferences.subscribe;
    if (typeof subscribe !== "function") return;
    return subscribe(() => setSnapshot(session.sidebarPreferences.snapshot()));
  }, [session]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const projectId =
    value ??
    (filed
      ? filed.id
      : channelId
        ? snapshot.data?.assignments[channelId]
        : undefined) ??
    "";
  const project = snapshot.data?.sections.find((item) => item.id === projectId);
  // Drawn in a folded composer's menu, it is a row that opens the choices
  // beside it, with the current workspace at its end.
  const menu = useComposerMenu();
  // In a composer a failure shows in its notice: this control can move in or
  // out of the menu, or lose its row's room, before anyone reads it.
  const notice = useComposerNotice();
  const fail = (message: string) => {
    if (notice) notice.show(message);
    else setError(message);
  };
  const choose = (next: string) => {
    notice?.clear();
    setError("");
    if (onChange) {
      onChange(next);
      return;
    }
    if (!channelId) return;
    const blocked = filed ? undefined : prepareSoloMove(session, channelId);
    if (blocked) {
      fail(blocked);
      return;
    }
    setBusy(true);
    void (
      filed
        ? filed.file(next || undefined)
        : session.sidebarPreferences.assign(channelId, next || undefined)
    )
      .catch((reason: unknown) =>
        fail(reason instanceof Error ? reason.message : String(reason)),
      )
      .finally(() => setBusy(false));
  };
  const name = project ? `Workspace: ${project.name}` : "Add workspace";
  if (channelId && regions.managed.has(channelId) && !filed) return null;
  const loading =
    !snapshot.data &&
    (snapshot.status === "idle" || snapshot.status === "loading");
  const choices = (
    <>
      <MenuRadioGroup value={projectId} onValueChange={choose}>
        <MenuRadioItem value="" closeOnClick>
          No workspace
        </MenuRadioItem>
        {orderedWorkspaces(snapshot.data).map((item) => (
          <MenuRadioItem key={item.id} value={item.id} closeOnClick>
            {item.name}
          </MenuRadioItem>
        ))}
      </MenuRadioGroup>
      {snapshot.status === "error" && (
        <MenuItem onClick={() => void session.sidebarPreferences.refresh()}>
          Retry workspaces
        </MenuItem>
      )}
    </>
  );
  if (menu)
    return (
      <MenuSubmenu>
        <MenuSubmenuTrigger
          label="Workspace"
          disabled={disabled || loading || busy}
          // On the row its width follows this name.
          data-fold-shows={project?.name ?? ""}
        >
          <MenuIcon>
            <Cube3dSphereIcon size={16} />
          </MenuIcon>
          Workspace
          <MenuTrailing value>{project?.name ?? "None"}</MenuTrailing>
        </MenuSubmenuTrigger>
        <MenuSubmenuPopup aria-label="Choose workspace">
          {choices}
        </MenuSubmenuPopup>
      </MenuSubmenu>
    );
  return (
    <span className={styles.control}>
      {/* Saving keeps the trigger focusable, so the choice returns focus to it. */}
      <MenuRoot
        onOpenChange={(open, details) => {
          if (open && busy) details.cancel();
        }}
      >
        <MenuTrigger
          disabled={disabled || loading}
          render={(props) => (
            <Button
              {...props}
              aria-disabled={busy || undefined}
              variant="ghost"
              size="sm"
              shape={project ? "capsule" : "icon"}
              style={{ maxWidth: "100%" }}
              aria-label={name}
              title={name}
            >
              <Cube3dSphereIcon size={16} aria-hidden="true" />
              {project && (
                <>
                  <span className={styles.name}>{project.name}</span>
                  <CaretDownIcon
                    size={12}
                    className="buzz-dropdown-chevron"
                    aria-hidden="true"
                  />
                </>
              )}
            </Button>
          )}
        />
        <MenuPopup side="top" align="end" aria-label="Choose workspace">
          {choices}
        </MenuPopup>
      </MenuRoot>
      {error && <span role="alert">{error}</span>}
    </span>
  );
}
