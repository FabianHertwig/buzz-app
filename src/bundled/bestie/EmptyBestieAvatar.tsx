import { useEffect, useRef, useState } from "react";
import { agentAvatars, avatarPacks } from "../../features/agents/avatar-packs";
import { useAvatarsStill } from "../../features/agents/PackedAgentAvatar";
import { RobotIcon } from "../../shared/design-system/icons";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import styles from "./EmptyBestieAvatar.module.css";

// Follow mobile's alternating character packs, using bundled stills offline.
const packs = ["fuzzies", "gloopies", "figgies"].map(
  (id) => avatarPacks.find((pack) => pack.id === id)?.avatarIds ?? [],
);
const characters = Array.from(
  { length: Math.max(...packs.map((pack) => pack.length)) },
  (_, index) => packs.flatMap((pack) => pack[index] ?? []),
)
  .flat()
  .flatMap((id) => {
    const avatar = agentAvatars.find((item) => item.id === id);
    return avatar ? [avatar] : [];
  });

/** An invitation, not an agent identity. Never plays videos or starts setup.
 * It holds one character while avatars stay still. */
export function EmptyBestieAvatar({ compact = false }: { compact?: boolean }) {
  const [index, setIndex] = useState(0);
  const container = useRef<HTMLSpanElement>(null);
  const still = useAvatarsStill();
  useEffect(() => {
    if (still) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    const update = () => {
      clearInterval(timer);
      if (document.hidden) return;
      timer = setInterval(() => {
        if (!container.current?.closest("[data-covered]"))
          setIndex((value) => (value + 1) % characters.length);
      }, 5_000);
    };
    update();
    document.addEventListener("visibilitychange", update);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, [still]);
  return (
    <span
      ref={container}
      className={compact ? styles.compact : styles.portrait}
      aria-hidden="true"
    >
      <span key={index} className={styles.character}>
        <Avatar
          src={characters[index]?.preview}
          alt=""
          fallback="Bestie"
          fallbackContent={<RobotIcon />}
          shape="squircle"
          size="fill"
          loading="eager"
        />
      </span>
    </span>
  );
}
