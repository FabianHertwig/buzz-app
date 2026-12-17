import { agentAvatars } from "./avatar-packs";
import { useAvatarPreview } from "../profiles/use-avatar-preview";

/** Static artwork shares the portrait's pack lookup and protected media path. */
export function useAgentPortraitSource(
  agent: { name: string; picture?: string | undefined },
  community?: string,
) {
  const pack = agentAvatars.find((avatar) => avatar.url === agent.picture);
  const src = useAvatarPreview(
    pack ? "" : (agent.picture ?? ""),
    community,
    "small",
  );
  return { pack, src: pack?.preview ?? src };
}
