import {
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { ComponentProps } from "react";
import type { ChannelSummary } from "../relay/contracts";
import type { RelaySession } from "../relay/session";
import { AlreadyConverted } from "../relay/channel-details";
import { CONVERSION_WARNING } from "../relay/channel-details-protocol";
import {
  canonicalDetailsName,
  detailsDraftErrors,
} from "../relay/channel-details-protocol";
import { viewerMember } from "../relay/membership";
import { channelIcon } from "../channels/channel-icon";
import { Button } from "../../shared/design-system/ui/Button";
import { Dialog } from "../../shared/design-system/ui/Dialog";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import { ChannelTextField } from "../../bundled/channels/ChannelTextField";

/** A group DM its viewer can turn into a private channel. A one-to-one DM stays
 * a DM: it is the pair's line to each other. Presentation gating only; the
 * relay authorizes the conversion. */
export function canConvertDirectMessage(
  session: Pick<RelaySession, "viewer" | "relayAuthor" | "channelDetails">,
  channel?: ChannelSummary,
) {
  return !!(
    session.viewer &&
    session.channelDetails?.convertDirectMessage &&
    channel?.channelType === "dm" &&
    (channel.members?.length ?? 0) > 2 &&
    channel.viewerRole !== "guest" &&
    viewerMember(channel, session.viewer) &&
    // The relay's moderation DM only carries its notices.
    (!session.relayAuthor || !channel.members?.includes(session.relayAuthor))
  );
}

const PrivateIcon = channelIcon({ private: true });

/** Name the channel, then convert in place. Always private: opening a DM to the
 * community is not one member's choice. */
export function ConvertDirectMessage({
  session,
  id,
  signal,
  close,
  finalFocus,
  onConverted,
}: {
  session: RelaySession;
  id: string;
  signal?: AbortSignal | undefined;
  close(): void;
  onConverted?: (() => void) | undefined;
  finalFocus?: ComponentProps<typeof Dialog>["finalFocus"];
}) {
  const notify = useToastNotification();
  const nameInput = useRef<HTMLInputElement>(null);
  const lifetime = useRef<AbortController | undefined>(undefined);
  const completed = useRef(false);
  const formId = useId();
  const [open, setOpen] = useState(true);
  const [name, setName] = useState("");
  const [edited, setEdited] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const channelName = canonicalDetailsName(name);
  const nameError = detailsDraftErrors({
    name: channelName,
    description: "",
    visibility: "private",
  }).name;

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);

  // Someone else converted it while this dialog was open.
  const channels = session.channels;
  const stillDirectMessage = useSyncExternalStore(
    (changed) => channels.subscribeList(changed, { traffic: false }),
    () => (channels.get?.(id)?.channelType ?? "dm") === "dm",
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: only the conversation changing, or our own attempt ending, decides
  useEffect(() => {
    if (stillDirectMessage || busy || completed.current) return;
    notify(new AlreadyConverted().message, "info");
    setOpen(false);
  }, [stillDirectMessage, busy]);
  const convert = async () => {
    const controller = lifetime.current;
    const run = session.channelDetails.convertDirectMessage;
    if (!controller || controller.signal.aborted || signal?.aborted || busy)
      return;
    setEdited(true);
    if (nameError || !run) return;
    const active = AbortSignal.any([
      controller.signal,
      ...(signal ? [signal] : []),
    ]);
    setBusy(true);
    setError("");
    try {
      // One write: the relay stores the conversion and the message that
      // explains it together, or neither.
      await run(id, channelName, active);
      if (active.aborted) return;
      notify("Converted to channel.", "success");
      completed.current = true;
      setOpen(false);
    } catch (reason) {
      if (active.aborted) return;
      // Nothing is left to convert: leave, don't offer a button that can
      // only repeat the refusal.
      if (reason instanceof AlreadyConverted) {
        notify(reason.message, "info");
        setOpen(false);
      } else
        setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(open) => {
        if (!open) setOpen(false);
      }}
      onOpenChangeComplete={(open) => {
        if (open) return;
        close();
        if (completed.current && !signal?.aborted) onConverted?.();
      }}
      initialFocus={nameInput}
      finalFocus={completed.current ? false : finalFocus}
      preventClose={busy}
      title="Convert to channel"
      size="compact"
      footerGap="compact"
      description={`Change this conversation to a private channel. It keeps its history and members. ${CONVERSION_WARNING} This can’t be undone.`}
      actions={
        <>
          <Button onClick={() => setOpen(false)} disabled={busy}>
            Cancel
          </Button>
          <Button
            type="submit"
            form={formId}
            variant="prominent"
            disabled={busy || !channelName || !!signal?.aborted}
          >
            Convert to channel
          </Button>
        </>
      }
    >
      <form
        id={formId}
        onSubmit={(event) => {
          event.preventDefault();
          void convert();
        }}
      >
        <ChannelTextField
          field="name"
          inputRef={nameInput}
          leading={<PrivateIcon size={16} />}
          value={name}
          error={edited ? nameError : undefined}
          disabled={busy}
          onChange={(value) => {
            setEdited(true);
            setName(value);
          }}
        />
      </form>
      {error && <p role="alert">{error}</p>}
    </Dialog>
  );
}
