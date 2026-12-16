import { createPortal } from "react-dom";
import { Button } from "../../shared/design-system/ui/Button";
import { useSyncExternalStore, useEffect, useRef, useState } from "react";
import type { Agents } from "../../features/agents/service";
import type { CommandsService } from "../../features/commands/service";
import { CreateChannelDialog } from "../../bundled/channels/CreateChannelDialog";
import { revealCreatedChannel } from "../../features/channel-navigation/created-channel";
import { newMessageTarget } from "../../features/channel-navigation/new-message-route";
import { useSidebarPreferences } from "../../bundled/channels/useSidebarPreferences";
import type { Navigation } from "../../features/navigation/controller";
import { focusWithKeyboard } from "../../shared/design-system/useKeyboardFocusVisibility";
import { useRelayConnection } from "../../features/relay/react";
import type { RelayData } from "../../features/relay/service";
import type { RelaySession } from "../../features/relay/session";
import { splitPartition } from "../../features/relay/partition";
import { NewGroupChat } from "../../features/solo/NewGroupChat";
import { NewWorkspace } from "../../features/solo/NewWorkspace";
import { soloDraftInput } from "../../features/solo/SoloDraft";
import { resumeSoloDraftTarget } from "../../features/channel-navigation/routes";
import { soloNavigationFor } from "../../features/channel-navigation/solo-navigation";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import {
  MenuRoot,
  MenuTrigger,
  MenuPopup,
  MenuItem,
  MenuIcon,
} from "../../shared/design-system/ui/Menu";
import {
  Cube3dSphereIcon,
  PlusIcon,
  UserCircleIcon,
  UsersIcon,
} from "../../shared/design-system/icons";

type Props = {
  relay: RelayData;
  navigator: Navigation;
  agents?: Agents | undefined;
  triggerContainer?: HTMLElement | null;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Registers `new.chat`, `new.channel`, `new.dm`, and `new.workspace` on
   * the host command registry. */
  commands?: Pick<CommandsService, "registerHost"> | undefined;
};

const labels = {
  chat: "New chat",
  channel: "New channel",
  dm: "New DM",
} as const;
type Action = keyof typeof labels;
const newSection = "New section";

export function NewMenu(props: Props) {
  const connection = useRelayConnection(props.relay);
  return (
    <ReadyNewMenu
      {...props}
      key={connection.scope ?? "disconnected"}
      session={connection.session}
      online={connection.status === "ready"}
      available={connection.status === "ready" || !!connection.cached}
    />
  );
}

function ReadyNewMenu({
  relay,
  navigator,
  agents,
  session,
  available,
  online,
  triggerContainer,
  open,
  onOpenChange,
  commands,
}: Props & { session: RelaySession; available: boolean; online: boolean }) {
  const preferences = useSidebarPreferences(session.sidebarPreferences);
  const scope = splitPartition(session.scope);
  const [creating, setCreating] = useState<
    "channel" | "section" | "groupChat"
  >();
  const canCreateChat =
    online &&
    !!scope &&
    scope.viewer === session.viewer &&
    session.channelWrites.available;
  const caret = useRef<HTMLButtonElement>(null);
  const finalFocus = useRef<HTMLElement>(null);
  const current = () => relay.snapshot().session === session;
  const disabled = (kind: Action) =>
    !available ||
    (kind === "channel" && !session.channelCreation.available) ||
    (kind === "dm" && !scope);
  const run = (kind: Action) => {
    if (!current() || disabled(kind)) return;
    finalFocus.current = caret.current;
    if (kind === "channel") {
      setCreating("channel");
      return;
    }
    if (kind === "dm") {
      if (scope)
        // Each is a new message; an addressed draft waits in Drafts & sent.
        void navigator.open(newMessageTarget(scope, []));
      return;
    }
    const target = navigator.snapshot().entry?.target;
    const destination = resumeSoloDraftTarget(session.scope, target);
    const input = destination === target ? soloDraftInput() : null;
    if (input) {
      focusWithKeyboard(input);
      return;
    }
    void navigator.open(destination);
  };
  const startDialog = (dialog: "section" | "groupChat") => {
    if (!current()) return;
    finalFocus.current = caret.current;
    setCreating(dialog);
  };
  const latest = useRef({ run, disabled, startDialog, preferences });
  latest.current = { run, disabled, startDialog, preferences };
  useEffect(() => {
    if (!commands) return;
    const removes = [
      ...(["chat", "channel", "dm"] as const).map((kind) =>
        commands.registerHost({
          id: `new.${kind}`,
          title: labels[kind],
          forPlugins: true,
          when: () => !latest.current.disabled(kind),
          run: () => latest.current.run(kind),
        }),
      ),
      commands.registerHost({
        id: "new.workspace",
        title: newSection,
        forPlugins: true,
        when: () => !!latest.current.preferences.sectionCreationWritable,
        run: () => latest.current.startDialog("section"),
      }),
    ];
    return () => {
      for (const remove of removes) remove();
    };
  }, [commands]);
  const target = useSyncExternalStore(
    navigator.subscribe,
    () => navigator.snapshot().entry?.target,
    () => undefined,
  );
  const resume =
    target && resumeSoloDraftTarget(session.scope, target) === target;
  const controls = (
    <>
      <Button
        variant="prominent"
        disabled={disabled("chat")}
        onClick={() => run("chat")}
      >
        {resume ? "Continue writing" : labels.chat}
      </Button>
      <MenuTrigger
        render={
          <IconButton
            ref={caret}
            disabled={!available}
            aria-label="New options"
            title="New options"
            shape="round"
            size="md"
            icon={<PlusIcon strokeWidth={2.5} size={18} />}
          />
        }
      />
    </>
  );
  return (
    <>
      <MenuRoot open={open} onOpenChange={onOpenChange}>
        {triggerContainer === undefined
          ? controls
          : triggerContainer && createPortal(controls, triggerContainer)}
        <MenuPopup finalFocus={creating ? false : undefined}>
          <MenuItem disabled={disabled("dm")} onClick={() => run("dm")}>
            <MenuIcon>
              <UserCircleIcon size={16} />
            </MenuIcon>
            {labels.dm}
          </MenuItem>
          <MenuItem
            disabled={!canCreateChat}
            onClick={() => startDialog("groupChat")}
          >
            <MenuIcon>
              <UsersIcon size={16} />
            </MenuIcon>
            New group chat
          </MenuItem>
          <MenuItem
            disabled={!preferences.sectionCreationWritable}
            onClick={() => startDialog("section")}
          >
            <MenuIcon>
              <Cube3dSphereIcon size={16} />
            </MenuIcon>
            {newSection}
          </MenuItem>
        </MenuPopup>
      </MenuRoot>
      <CreateChannelDialog
        open={creating === "channel"}
        onOpenChange={(next) => {
          if (!next) setCreating(undefined);
        }}
        session={session}
        agents={agents}
        finalFocus={finalFocus}
        destinations={preferences.data?.sections ?? []}
        initialGroup=""
        groupsReady={preferences.writable}
        onCreate={async (input) => {
          const channelId = await session.channelCreation.create(input);
          revealCreatedChannel(relay, session, navigator, input, channelId);
        }}
      />
      {creating === "groupChat" && (
        <NewGroupChat
          session={session}
          navigator={navigator}
          current={current}
          available={canCreateChat}
          close={() => setCreating(undefined)}
          finalFocus={finalFocus}
        />
      )}
      {creating === "section" && (
        <NewWorkspace
          noun="section"
          session={session}
          create={(section) =>
            session.sidebarPreferences.createSection(section)
          }
          close={() => setCreating(undefined)}
          finalFocus={finalFocus}
          onCreated={async (id) => {
            if (!current()) return;
            await soloNavigationFor(session)?.openCreatedWorkspace(id);
          }}
        />
      )}
    </>
  );
}
