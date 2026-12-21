import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { RelaySession } from "../../features/relay/session";
import type { ChannelSummary } from "../../features/relay/contracts";
import { splitPartition } from "../../features/relay/partition";
import type { Navigation } from "../../features/navigation/controller";
import { Dialog } from "../../shared/design-system/ui/Dialog";
import { Button } from "../../shared/design-system/ui/Button";
import { Input } from "../../shared/design-system/ui/Input";
import { Textarea } from "../../shared/design-system/ui/Textarea";
import { useMemberSearch } from "./useMemberSearch";
import { FLAT_CHAT_LABEL } from "../../features/solo/labels";

type Recipient = { pubkey: string; name: string };

// The channel must still be private and contain precisely the reviewed audience.
export function exactAudience(
  channel: ChannelSummary | undefined,
  id: string,
  viewer: string,
  keys: readonly string[],
) {
  const expected = new Set([viewer, ...keys]);
  return !!(
    expected.size > 1 &&
    channel?.id === id &&
    channel.visibility === "private" &&
    !channel.readOnly &&
    !channel.archived &&
    !channel.cached &&
    !channel.metadataCached &&
    !channel.pending &&
    !channel.metadataPending &&
    channel.members?.length === expected.size &&
    channel.members.every((key) => expected.delete(key))
  );
}

export function ShareCopy({
  session,
  content,
  close,
  navigator,
  current,
}: {
  session: RelaySession;
  content: string;
  close(): void;
  navigator: Navigation;
  current(): boolean;
}) {
  const [selected, select] = useState<Recipient[]>([]);
  const [body, setBody] = useState(content);
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const alive = useRef(false);
  const sending = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const { selectable } = useSyncExternalStore(
    session.agentChoices.subscribe,
    session.agentChoices.snapshot,
    session.agentChoices.snapshot,
  );
  const search = useMemberSearch(session, query, !!query.trim());
  const keys = selected.map((p) => p.pubkey);
  const choices = new Map<string, Recipient>();
  for (const person of [
    ...selectable.filter((a) =>
      a.name.toLowerCase().includes(query.trim().toLowerCase()),
    ),
    ...search.people,
  ]) {
    if (person.pubkey !== session.viewer && !keys.includes(person.pubkey))
      choices.set(person.pubkey, person);
  }
  const disabled = busy || !!error;
  const valid = !!keys.length && !!body.trim() && !query.trim() && !disabled;
  const submit = async () => {
    if (!valid || sending.current) return;
    sending.current = true;
    setBusy(true);
    let created = false;
    let queued = false;
    const active = () => alive.current && current();
    try {
      const scope = splitPartition(session.scope);
      if (
        !scope ||
        !session.viewer ||
        scope.viewer !== session.viewer ||
        !active()
      )
        throw new Error("Reconnect before sharing.");
      const channelId = await session.channelCreation.create({
        name: `Shared note · ${crypto.randomUUID().slice(0, 6)}`,
        visibility: "private",
        // A relay without channel labels refuses a labeled create.
        ...(session.channels.channelIdentity?.() === false
          ? {}
          : { labels: [FLAT_CHAT_LABEL] }),
      });
      created = true;
      if (!active()) throw new Error("Connection changed.");
      const results = await Promise.allSettled(
        keys.map((key) => session.memberAdditions.add(channelId, key)),
      );
      const failure = results.find((r) => r.status === "rejected");
      if (failure) throw failure.reason;
      if (!active()) throw new Error("Connection changed.");
      const actual = await session.channelWrites.refreshMembership(channelId);
      if (!active() || !exactAudience(actual, channelId, session.viewer, keys))
        throw new Error("Couldn’t confirm the private audience.");
      // Never forward the source event, notifications, attachments or reply tags.
      session.messages.send(channelId, body.trim(), []);
      queued = true;
      const next = await navigator.open({
        version: 1,
        kind: "conversation",
        scope,
        channelId,
      });
      if (next.status !== "opened") throw new Error();
      close();
    } catch (reason) {
      if (alive.current)
        setError(
          queued
            ? "Message queued. Check delivery in the new chat."
            : `No message sent. ${reason instanceof Error ? reason.message : "Couldn’t share."}${created ? " Check for an empty chat before trying again." : ""}`,
        );
    } finally {
      if (alive.current) setBusy(false);
    }
  };
  const chip = (person: Recipient, remove: boolean) => (
    <Button
      key={person.pubkey}
      size="sm"
      variant="outline-subtle"
      title={person.pubkey}
      disabled={disabled}
      aria-label={(remove ? "Remove " : "Add ") + person.name}
      onClick={() => {
        select(
          remove
            ? selected.filter((p) => p.pubkey !== person.pubkey)
            : [...selected, person],
        );
        setQuery("");
      }}
    >
      {person.name}
      {remove ? " ×" : ""}
    </Button>
  );
  return (
    <Dialog
      open
      title="Share a copy"
      description="Start a separate private chat with just this text. The original stays where it is."
      preventClose={busy}
      dismissOnOutsideClick={false}
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
      actions={
        <>
          <Button disabled={busy} onClick={close}>
            {error ? "Close" : "Cancel"}
          </Button>
          {!error && (
            <Button
              variant="prominent"
              disabled={!valid}
              loading={busy}
              onClick={() => void submit()}
            >
              Send copy
            </Button>
          )}
        </>
      }
    >
      <div className="grid gap-3">
        <strong>To</strong>
        {!!selected.length && (
          <div className="flex flex-wrap gap-2">
            {selected.map((p) => chip(p, true))}
          </div>
        )}
        <Input
          value={query}
          onValueChange={setQuery}
          disabled={disabled}
          placeholder="Find people or agents"
          aria-label="Find people or agents"
          maxLength={100}
        />
        <div className="flex flex-wrap gap-2">
          {[...choices.values()]
            .slice(0, query ? 8 : 4)
            .map((p) => chip(p, false))}
        </div>
        {query.trim() && (
          <span className="text-caption text-subtle" role="status">
            {search.loading
              ? "Searching…"
              : search.error ||
                (choices.size
                  ? "Choose a recipient or clear the search."
                  : "No matches.")}
          </span>
        )}
        <strong>Review the text</strong>
        <Textarea
          aria-label="Review the text"
          value={body}
          readOnly={disabled}
          rows={6}
          onChange={(e) => setBody(e.target.value)}
          onKeyDown={(e) => {
            if (
              e.key === "Enter" &&
              !e.nativeEvent.isComposing &&
              !e.shiftKey &&
              (e.metaKey || e.ctrlKey)
            ) {
              e.preventDefault();
              void submit();
            }
          }}
        />
        <span className="text-caption text-subtle">
          Sent as you. File links left in the text may open for recipients.
          Replies and future updates stay in the original chat.
        </span>
        {error && <div role="alert">{error}</div>}
      </div>
    </Dialog>
  );
}
