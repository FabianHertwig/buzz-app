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
import {
  canonicalDetailsName,
  detailsDraftErrors,
} from "../relay/channel-details-protocol";
import {
  adoptConversionNotice,
  conversionNotice,
  postConversionNotice,
} from "../relay/conversion-notice";
import { viewerMember } from "../relay/membership";
import { PublishRejected } from "../relay/outbox";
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
    return () => {
      controller.abort();
      leave.current();
    };
  }, []);

  // The notice is saved before the conversion is published and held until the
  // relay confirms it, so a restart in between still posts it (or drops it).
  const notice = useRef<{
    id: string;
    release(): void;
    refuse(): void;
  }>(undefined);
  // Leaving with the result unknown: the stored conversion decides, not us.
  const handOffNotice = () => {
    const pending = notice.current;
    notice.current = undefined;
    if (pending && session.outbox)
      adoptConversionNotice(session.outbox, pending);
  };
  const leave = useRef(handOffNotice);
  leave.current = handOffNotice;
  const dropNotice = () => {
    const pending = notice.current;
    notice.current = undefined;
    if (!pending) return;
    pending.refuse();
    void session.outbox?.dismiss(pending.id).catch(() => {});
  };
  // Someone else converted it while this dialog was open. An attempt of our
  // own, in flight or uncertain, settles itself.
  const channels = session.channels;
  const stillDirectMessage = useSyncExternalStore(
    (changed) => channels.subscribeList(changed, { traffic: false }),
    () => (channels.get?.(id)?.channelType ?? "dm") === "dm",
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: only the conversation changing, or our own attempt ending, decides
  useEffect(() => {
    if (stillDirectMessage || busy || completed.current || notice.current)
      return;
    notify(new AlreadyConverted().message, "info");
    setOpen(false);
  }, [stillDirectMessage, busy]);
  const convert = async () => {
    const controller = lifetime.current;
    const run = session.channelDetails.convertDirectMessage;
    const outbox = session.outbox;
    if (!controller || controller.signal.aborted || signal?.aborted || busy)
      return;
    setEdited(true);
    if (nameError || !run) return;
    if (!outbox?.supports(9)) {
      setError("Messages can’t be sent on this connection. Try again later.");
      return;
    }
    const active = AbortSignal.any([
      controller.signal,
      ...(signal ? [signal] : []),
    ]);
    setBusy(true);
    setError("");
    // Whether the held notice belongs to the command this attempt signed. One
    // left by an earlier attempt names a command whose result is unknown.
    let signedHere = false;
    try {
      const command = await run(id, channelName, active, async (command) => {
        // A second attempt signs a new command with its own notice. The
        // first one's conversion may still have landed: the stored
        // conversion decides whether its notice is sent.
        handOffNotice();
        if (!outbox.sendHeld) return;
        let release = () => {};
        let refuse = () => {};
        const confirmed = new Promise<void>((resolve, reject) => {
          release = resolve;
          refuse = () => reject(new Error("Not converted."));
        });
        confirmed.catch(() => {});
        const template = conversionNotice(id, command, channelName);
        const receipt = outbox.sendHeldWithReceipt?.(template, () => confirmed);
        notice.current = {
          id: receipt?.id ?? outbox.sendHeld(template, () => confirmed),
          release,
          refuse,
        };
        signedHere = true;
        // In storage before the conversion is published, so stopping in
        // between cannot lose the explanation. A save that fails stops here:
        // the conversion cannot be undone, and its notice would never send.
        try {
          await receipt?.persisted;
        } catch {
          dropNotice();
          throw new Error(
            "Couldn’t save on this device, so nothing was converted. Try again.",
          );
        }
      });
      // Converted. Without a notice of this attempt, an earlier attempt
      // converted it or the host has no held sends; one whose held attempt
      // timed out meanwhile is posted again.
      postConversionNotice(
        outbox,
        conversionNotice(id, command, channelName),
        notice.current,
      );
      notice.current = undefined;
      if (active.aborted) return;
      notify("Converted to channel.", "success");
      completed.current = true;
      setOpen(false);
    } catch (reason) {
      // Only a refusal means no conversion. An uncertain result keeps the
      // notice held: converting again checks, then releases or replaces it,
      // and leaving hands it to the check against the stored conversion.
      // A refusal answers only for the command signed here. Finding the
      // conversation already converted says nothing about an earlier
      // attempt's command, which may be the one that converted it.
      if (reason instanceof PublishRejected && signedHere) dropNotice();
      else if (reason instanceof AlreadyConverted) handOffNotice();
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
        if (open) return;
        handOffNotice();
        setOpen(false);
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
      description="Change this conversation to a private channel. It keeps its history and members. People added later can read the full history. This can’t be undone."
      actions={
        <>
          <Button
            onClick={() => {
              handOffNotice();
              setOpen(false);
            }}
            disabled={busy}
          >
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
