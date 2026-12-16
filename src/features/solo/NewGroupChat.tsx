import {
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
} from "react";
import { ChannelDurationField } from "../../bundled/channels/ChannelDurationField";
import { privacyConsequence } from "../../bundled/channels/ChannelPrivacyConfirmation";
import { ChannelTextField } from "../../bundled/channels/ChannelTextField";
import { Button } from "../../shared/design-system/ui/Button";
import { Dialog } from "../../shared/design-system/ui/Dialog";
import { Switch } from "../../shared/design-system/ui/Switch";
import { knownAgentPubkeys } from "../agents/known";
import { agentUnavailable } from "../agents/choices";
import { conversationTarget } from "../channel-navigation/routes";
import { RecipientPicker } from "../direct-messages/RecipientPicker";
import type { Recipient } from "../direct-messages/usePeople";
import type { Navigation } from "../navigation/controller";
import {
  useVerifiedNames,
  withVerifiedNames,
} from "../profiles/useVerifiedNames";
import { canonicalDetailsName } from "../relay/channel-details-protocol";
import {
  ChatNotStarted,
  DEFAULT_TEMPORARY_CHANNEL_TTL_SECONDS,
} from "../relay/channel-writes";
import type { RelaySession } from "../relay/session";
import { rememberPrivateHistory } from "./private-history";
import styles from "./WorkspaceSettings.module.css";

export function NewGroupChat({
  session,
  navigator,
  current,
  available,
  close,
  finalFocus,
  onCreated,
}: {
  session: RelaySession;
  navigator: Navigation;
  current(): boolean;
  available: boolean;
  close(): void;
  onCreated?(id: string): Promise<void>;
  finalFocus: ComponentProps<typeof Dialog>["finalFocus"];
}) {
  const input = useRef<HTMLInputElement>(null);
  const create = useRef<HTMLButtonElement>(null);
  const [created, setCreated] = useState(false);
  const [open, setOpen] = useState(true);
  const [name, setName] = useState("");
  const [isPublic, setPublic] = useState(false);
  const [ttl, setTtl] = useState<number>();
  const [temporaryTtl, setTemporaryTtl] = useState(
    DEFAULT_TEMPORARY_CHANNEL_TTL_SECONDS,
  );
  const [people, setPeople] = useState<Recipient[]>([]);
  const [typed, setTyped] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const profiles = useSyncExternalStore(
    session.profiles.subscribe,
    session.profiles.snapshot,
  );
  const labels = withVerifiedNames(
    people,
    useVerifiedNames(session, people),
    profiles,
  );
  const title = canonicalDetailsName(name);
  const canCreate =
    available && !!title && (isPublic || people.length > 0) && !typed && !busy;
  const closing = useRef(false);
  function dismiss() {
    closing.current = true;
    setOpen(false);
  }

  async function submit() {
    if (!canCreate || !current() || closing.current) return;
    setBusy(true);
    setError("");
    const id = crypto.randomUUID();
    const keys = people.map((person) => person.pubkey);
    let started = false;
    try {
      const choices = session.agentChoices.snapshot();
      const agents = knownAgentPubkeys(session.profiles.snapshot(), choices);
      const selectable = new Set(
        choices.selectable.map((agent) => agent.pubkey),
      );
      if (
        people.some(
          ({ pubkey, isAgent }) =>
            pubkey === session.viewer ||
            agentUnavailable(session, pubkey) ||
            ((isAgent || agents.has(pubkey)) && !selectable.has(pubkey)),
        )
      )
        throw new Error(
          "A selected member is unavailable. Check the member list.",
        );
      // One create admits the whole selection. The outbox owns resends until
      // the relay confirms this exact chat or definitively refuses it.
      const { ready } = session.channelWrites.start(
        id,
        title,
        keys,
        ttl,
        true,
        undefined,
        { channelType: "stream", visibility: isPublic ? "public" : "private" },
      );
      started = true;
      await ready;
      if (
        !isPublic &&
        people.some((person) => !person.isAgent && !agents.has(person.pubkey))
      )
        rememberPrivateHistory(session.scope, id);
    } catch (reason) {
      if (started && !(reason instanceof ChatNotStarted)) {
        setError(
          "Creation is unconfirmed. Check your sidebar before starting another chat.",
        );
        return;
      }
      setBusy(false);
      setError(
        reason instanceof Error
          ? reason.message
          : "Couldn’t create the chat. Try again.",
      );
      return;
    }
    await onCreated?.(id);
    if (!input.current || closing.current) return;
    if (current()) {
      const result = await navigator.open(
        conversationTarget(session.scope, id),
        { focus: "composer" },
      );
      if (result.status !== "failed") {
        setCreated(true);
        dismiss();
        return;
      }
    }
    setError("Chat created. Open it from your sidebar.");
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) dismiss();
      }}
      onOpenChangeComplete={(next) => {
        if (!next) close();
      }}
      dismissOnOutsideClick={false}
      title="New group chat"
      description={
        <span aria-live="polite">
          {isPublic
            ? privacyConsequence("public")
            : "Only members can read and post. Once another person joins a private chat, you can’t make it public, even if they leave."}{" "}
          Mention an agent to get a reply. Reply in its thread to continue.
        </span>
      }
      initialFocus={input}
      finalFocus={created ? false : finalFocus}
      actions={
        <>
          <Button onClick={dismiss}>{busy ? "Close" : "Cancel"}</Button>
          <Button
            ref={create}
            focusableWhenDisabled
            variant="prominent"
            loading={busy && !error}
            disabled={!canCreate}
            onClick={() => void submit()}
          >
            {isPublic ? "Create public chat" : "Create chat"}
          </Button>
        </>
      }
    >
      {/* Keep the recipient field below the sticky actions when the dialog scrolls. */}
      <div className={`${styles.fields} isolate`}>
        <ChannelTextField
          field="name"
          creation
          inputRef={input}
          value={name}
          onChange={setName}
          disabled={busy}
        />
        <Switch
          label="Public"
          checked={isPublic}
          disabled={busy}
          onCheckedChange={setPublic}
        />
        <ChannelDurationField
          label="Lifetime"
          temporary={ttl !== undefined}
          ttlSeconds={temporaryTtl}
          disabled={busy}
          onChange={(next) => {
            setTtl(next);
            if (next !== undefined) setTemporaryTtl(next);
          }}
        />
        <RecipientPicker
          session={session}
          scope={session.scope}
          selected={people}
          labels={labels}
          disabled={busy}
          maxRecipients={32}
          appearance="field"
          initiallyOpen={false}
          searchOnly
          onChange={setPeople}
          onTyped={setTyped}
          onComplete={() => create.current?.focus()}
        />
        {error && (
          <p role="alert" className="text-body-sm text-danger">
            {error}
          </p>
        )}
        {!available && !busy && (
          <p role="status">Reconnect to create a chat.</p>
        )}
      </div>
    </Dialog>
  );
}
