import { useState } from "react";
import type { ChannelMessage } from "../../features/relay/contracts";
import { Button } from "../../shared/design-system/ui/Button";
import { Dialog } from "../../shared/design-system/ui/Dialog";
import { Field } from "../../shared/design-system/ui/Field";
import { Select } from "../../shared/design-system/ui/Select";
import { Textarea } from "../../shared/design-system/ui/Textarea";
import { moderate, type ModerationChange } from "./moderation";

const DURATIONS = [
  { value: "3600", label: "1 hour" },
  { value: "86400", label: "1 day" },
  { value: "604800", label: "1 week" },
];

const failure = (cause: unknown) =>
  cause instanceof Error && cause.message.startsWith("restricted:")
    ? "You can no longer moderate this person."
    : cause instanceof Error && cause.message
      ? cause.message
      : "The relay did not accept the change. Try again.";

/** Remove a message, or time its author out, as a community moderator. */
export function ModerateDialog({
  mode,
  community,
  message,
  close,
}: {
  mode: "remove" | "timeout";
  community: string;
  message: ChannelMessage;
  close(): void;
}) {
  const [duration, setDuration] = useState(DURATIONS[0]?.value ?? "3600");
  const [reason, setReason] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const run = async (change: ModerationChange) => {
    if (pending) return;
    setPending(true);
    setError(undefined);
    try {
      await moderate(community, change);
      close();
    } catch (cause) {
      setError(failure(cause));
      setPending(false);
    }
  };
  const note = reason.trim() ? { reason: reason.trim() } : {};
  const remove = mode === "remove";
  return (
    <Dialog
      size="compact"
      open
      dismissOnOutsideClick={false}
      onOpenChange={(open) => !open && close()}
      preventClose={pending}
      title={remove ? "Remove message" : "Time out member"}
      description={
        remove
          ? "Only this copy is hidden for everyone in the community. The removal is recorded with your name."
          : "They can still read, but can't post until the timeout ends. The timeout is recorded with your name."
      }
      actions={
        <>
          <Button disabled={pending} onClick={close}>
            Cancel
          </Button>
          {!remove && (
            <Button
              disabled={pending}
              onClick={() =>
                void run({ action: "untimeout", pubkey: message.authorId })
              }
            >
              Lift timeout
            </Button>
          )}
          <Button
            variant="destructive"
            loading={pending}
            disabled={pending}
            onClick={() =>
              void run(
                remove
                  ? {
                      action: "remove",
                      channel: message.channelId,
                      event: message.id,
                      ...note,
                    }
                  : {
                      action: "timeout",
                      pubkey: message.authorId,
                      until: Math.floor(Date.now() / 1000) + Number(duration),
                      ...note,
                    },
              )
            }
          >
            {remove ? "Remove" : "Time out"}
          </Button>
        </>
      }
    >
      {!remove && (
        <Select
          label="Duration"
          variant="field"
          value={duration}
          disabled={pending}
          onValueChange={setDuration}
          groups={[{ label: "", options: DURATIONS }]}
        />
      )}
      <Field
        label={remove ? "Public reason" : "Reason"}
        optional
        description={
          remove
            ? "Anyone who can read this channel can see this reason."
            : "The timeout notice includes this reason."
        }
      >
        <Textarea
          rows={2}
          maxLength={500}
          value={reason}
          disabled={pending}
          onChange={(event) => setReason(event.target.value)}
        />
      </Field>
      {error && (
        <p role="alert" className="text-body text-subtle">
          {error}
        </p>
      )}
    </Dialog>
  );
}
