import { PlusIcon } from "../../shared/design-system/icons/index";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import {
  MenuItem,
  MenuPopup,
  MenuRoot,
  MenuSeparator,
  MenuTrigger,
} from "../../shared/design-system/ui/Menu";

/** The Agents section's start control: a conversation with one of the
 * owner's teams, or a new agent chat on the New chat page. Without teams
 * it is the plain new-chat button. */
export function AgentsNewMenu({
  teams,
  openTeam,
  newMessage,
}: {
  teams: readonly Readonly<{ id: string; name: string }>[];
  openTeam: (id: string) => void;
  newMessage: () => void;
}) {
  const label = "New agent chat";
  if (!teams.length)
    return (
      <IconButton
        size="compact"
        aria-label={label}
        title={label}
        onClick={newMessage}
        icon={<PlusIcon strokeWidth={2.5} size={15} />}
      />
    );
  return (
    <MenuRoot>
      <MenuTrigger
        render={(props) => (
          <IconButton
            {...props}
            size="compact"
            aria-label={label}
            title={label}
            icon={<PlusIcon strokeWidth={2.5} size={15} />}
          />
        )}
      />
      <MenuPopup side="bottom" align="end" aria-label={label}>
        {teams.map((team) => (
          <MenuItem key={team.id} onClick={() => openTeam(team.id)}>
            {team.name}
          </MenuItem>
        ))}
        <MenuSeparator />
        <MenuItem onClick={newMessage}>New agent chat</MenuItem>
      </MenuPopup>
    </MenuRoot>
  );
}
