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
        return true;
      } catch (reason) {
        if (mounted.current)
          setError(reason instanceof Error ? reason.message : String(reason));
        return false;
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

/** Asks once whether agents should switch to threads now that others are in
 * the chat, in the composer's notice strip. Doesn't hold back a send. */
export function RepliesNote({
  busy,
  error,
  choose,
  onChosen,
}: Pick<ReturnType<typeof useRepliesNote>, "busy" | "error" | "choose"> & {
  /** After a saved answer the note goes away; focus goes back to writing. */
  onChosen?: () => void;
}) {
  const answer = (choice: "thread" | "keep") =>
    void choose(choice).then((saved) => {
      if (saved) onChosen?.();
    });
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
            focusableWhenDisabled
            onClick={() => answer("keep")}
          >
            Keep here
          </Button>
          <Button
            variant="subtle"
            size="sm"
            disabled={busy}
            focusableWhenDisabled
            onClick={() => answer("thread")}
          >
            Use threads
          </Button>
        </span>
      </div>
    </div>
  );
}
