import { UsersIcon } from "../icons/index";

/** Display-only group mention. The host owns audience eligibility and copy. */
export function ChannelMentionChip({
  label,
  title,
  self = false,
}: {
  label: string;
  title: string;
  self?: boolean;
}) {
  return (
    <span
      className="inline-chip"
      data-mention-kind="channel"
      data-mention-self={self ? "" : undefined}
      title={title}
    >
      <UsersIcon aria-hidden="true" className="inline-chip-icon" />
      <span className="inline-chip-label">{label}</span>
    </span>
  );
}
