import { useEffect, useState, useSyncExternalStore } from "react";
import type { Agents } from "../../features/agents/service";
import { useChannelList } from "../../features/relay/react";
import type { RelayData } from "../../features/relay/service";
import type { RelaySession } from "../../features/relay/session";
import { Select } from "../../shared/design-system/ui/Select";
import { Switch } from "../../shared/design-system/ui/Switch";
import type { PullChecklist } from "./pull";
import styles from "./GitHub.module.css";

type AgentsService = Pick<Agents, "snapshot" | "subscribe" | "githubPrAutoFix">;

/** Turns auto-fix on or off for the viewer's pull request in their Solo
 * chat, with a local agent in that chat, through the host's auto-fix. */
export function AutoFix({
  relay,
  agents,
  channelId,
  url,
  label,
  pull,
}: {
  relay: RelayData;
  agents: AgentsService;
  channelId: string;
  url: string;
  label: string;
  pull: PullChecklist;
}) {
  const state = useSyncExternalStore(relay.subscribe, relay.snapshot);
  return state.status === "ready" && agents.githubPrAutoFix ? (
    <SessionAutoFix
      key={state.generation}
      session={state.session}
      agents={agents}
      channelId={channelId}
      url={url}
      label={label}
      pull={pull}
    />
  ) : null;
}

function SessionAutoFix({
  session,
  agents,
  channelId,
  url,
  label,
  pull,
}: {
  session: RelaySession;
  agents: AgentsService;
  channelId: string;
  url: string;
  label: string;
  pull: PullChecklist;
}) {
  const list = useChannelList(session.channels);
  // Read for its changes: who is fixing comes from the host's auto-fix.
  const snapshot = useSyncExternalStore(agents.subscribe, agents.snapshot);
  const [watchId, setWatchId] = useState<string>();
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const autoFix = agents.githubPrAutoFix;
  useEffect(() => {
    let live = true;
    setWatchId(undefined);
    autoFix
      ?.watchId(url)
      .then((id) => live && setWatchId(id))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [autoFix, url]);
  const channel = list.channels.find((item) => item.id === channelId);
  if (
    !autoFix ||
    !watchId ||
    snapshot.status !== "ready" ||
    !autoFix.available() ||
    channel?.channelType !== "solo" ||
    channel.archived ||
    channel.readOnly ||
    !pull.authored
  )
    return null;
  const { candidates, active, other, chosen } = autoFix.agents({
    watchId,
    channel: channel.id,
    members: channel.members ?? [],
    remembered: selected || undefined,
  });
  const open = ["open", "draft"].includes(pull.state);
  // A pull request that merged or closed shows the switch only to turn it off.
  if (!active && (!open || !candidates.length)) return null;
  const loading = !!(active ?? chosen)?.attentionPending;
  const attentionOff = !!chosen && !chosen.attentionEnabled;
  const paused = !active && !!chosen && autoFix.paused(chosen, watchId);
  async function change(on: boolean) {
    if (busy || !autoFix || !channel) return;
    const agent = on ? chosen : active;
    if (!agent) return;
    setBusy(true);
    setError(undefined);
    try {
      if (on) await autoFix.enable(agent, { url, label, channel: channel.id });
      else await autoFix.disable(agent, url);
    } catch (caught) {
      setError(
        caught instanceof Error && caught.message
          ? caught.message
          : `Couldn’t turn auto-fix ${on ? "on" : "off"}. Try again.`,
      );
    } finally {
      setBusy(false);
    }
  }
  const note = error
    ? error
    : active && !active.attentionEnabled
      ? `Attention is off, so ${active.name} isn’t fixing anything. Turn it on in Settings → Plugins, or turn auto-fix off.`
      : active
        ? `${active.name} is fixing failing checks and review feedback as they come in.`
        : attentionOff
          ? "Turn on Attention in Settings → Plugins to use auto-fix."
          : paused
            ? `${chosen?.name}’s auto-fix Interest for this pull request is paused. Resume it in its Attention tab to turn auto-fix on.`
            : other && chosen === other
              ? `${other.name} already watches this pull request for another job. Auto-fix moves that watch here, and turning it off won’t give it back.`
              : "Let an agent fix failing checks and review feedback as they come in.";
  return (
    <div className={styles.autoFix}>
      <span
        className={styles.pullActionNote}
        role={error ? "alert" : undefined}
      >
        {note}
      </span>
      <span className={styles.resolutionAction}>
        {!active && candidates.length > 1 && (
          <Select
            label="Agent"
            variant="inline"
            size="sm"
            value={selected}
            placeholder="Choose agent"
            disabled={busy}
            groups={[
              {
                label: "Chat agents",
                options: candidates.map((agent) => ({
                  value: agent.key,
                  label: agent.name,
                })),
              },
            ]}
            onValueChange={setSelected}
          />
        )}
        <Switch
          label="Auto-fix"
          checked={!!active}
          disabled={
            busy || loading || (!active && (!chosen || attentionOff || paused))
          }
          onCheckedChange={(on) => void change(on)}
        />
      </span>
    </div>
  );
}
