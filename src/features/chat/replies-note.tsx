import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "../../shared/design-system/ui/Button";
import styles from "../messages/OutsideMentions.module.css";
import type { RelaySession } from "../relay/session";
import { useListedChannel } from "../relay/listed-channel";
import { useSoloMembers } from "../solo/people";
import { canRenameChat } from "../solo/Lifetime";
import { asksAboutReplies, chooseReplies } from "./replies";

/** The one-time question about agent replies in a chat that answers at the
 * top level, once someone besides its creator and agents is in it. `ask`
 * holds only for someone who can write the chat's labels. */
export function useRepliesNote(
  session: RelaySession,
  channelId: string,
  enabled: boolean,
) {
  const channel = useListedChannel(
    enabled ? session.channels : undefined,
    channelId,
    (listed) => listed,
  );
  const unanswered = asksAboutReplies(channel, true);
  const { withPeople } = useSoloMembers(
    session,
    channelId,
    enabled && unanswered,
  );
  const canChoose =
    !!channel &&
    canRenameChat(session, channel) &&
    (channel.viewerRole === "owner" || channel.viewerRole === "admin");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );
  const choose = useCallback(
    async (choice: "thread" | "keep") => {
      setBusy(true);
      setError(undefined);
      try {
        await chooseReplies(session, channelId, choice);
      } catch (reason) {
        if (mounted.current)
          setError(reason instanceof Error ? reason.message : String(reason));
      } finally {
        if (mounted.current) setBusy(false);
      }
    },
    [session, channelId],
  );
  return {
    ask: enabled && unanswered && withPeople && canChoose,
    canChoose,
    busy,
    error,
    choose,
  };
}

/** Placeholder for Vogue's strip: asks once whether agents should switch to
 * threads now that others are in the chat. Doesn't hold back a send. */
export function RepliesNote({
  busy,
  error,
  choose,
}: Pick<ReturnType<typeof useRepliesNote>, "busy" | "error" | "choose">) {
  return (
    <div
      role="status"
      className={`${styles.strip} text-body-sm`}
      data-replies-note=""
    >
      <div className={styles.row}>
        <span className={styles.text}>
          {error
            ? "That didn't save. Try again."
            : "Agents reply here. Use threads now that others are in this chat?"}
        </span>
        <span className={styles.toggle}>
          <Button
            variant="quiet"
            size="sm"
            disabled={busy}
            onClick={() => void choose("keep")}
          >
            Keep here
          </Button>
          <Button
            variant="subtle"
            size="sm"
            disabled={busy}
            onClick={() => void choose("thread")}
          >
            Use threads
          </Button>
        </span>
      </div>
    </div>
  );
}
