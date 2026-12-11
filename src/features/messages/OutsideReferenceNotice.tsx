import { ContextNoticeShell } from "../../shared/design-system/ui/ContextNotice";
import { BellSlashIcon } from "../../shared/design-system/icons";
import styles from "./OutsideMentions.module.css";

/**
 * Where nobody a draft names can be added (a DM, a Solo chat): says who is
 * outside it and won't be notified. Nothing to decide, so no control and no
 * question (mentions spec §7).
 */
export function OutsideReferenceNotice({
  people,
  place,
}: {
  people: readonly { pubkey: string; name: string }[];
  place: "DM" | "chat";
}) {
  const named = people.filter(
    (person, index) =>
      people.findIndex((item) => item.pubkey === person.pubkey) === index,
  );
  if (!named.length) return null;
  return (
    <ContextNoticeShell
      role="status"
      aria-label={`People outside this ${place}`}
      data-outside-mentions=""
    >
      {named.map((person) => (
        <div
          key={person.pubkey}
          className={styles.row}
          data-outside-person={person.pubkey}
        >
          <span className={styles.icon} aria-hidden="true">
            <BellSlashIcon size={16} />
          </span>
          <span className={styles.text}>
            <strong>{person.name}</strong> isn't in this {place} and won't be
            notified.
          </span>
        </div>
      ))}
    </ContextNoticeShell>
  );
}
