import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { Agents } from "../../features/agents/types";
import {
  type AddedAgent,
  type AgentRow,
  createPairingClient,
  nativePairing,
  type PairingNative,
} from "../../features/pairing/client";
import { writeClipboardText } from "../../shared/clipboard";
import { Button } from "../../shared/design-system/ui/Button";
import { Dialog } from "../../shared/design-system/ui/Dialog";
import { Input } from "../../shared/design-system/ui/Input";
import { Select } from "../../shared/design-system/ui/Select";

const MAX_AGENTS = 10;
const TOOLS = [
  { value: "buzz.goose/goose", label: "goose" },
  { value: "buzz.codex/codex", label: "Codex" },
  { value: "buzz.claude-code/claude-code", label: "Claude Code" },
] as const;
const newRow = (): AgentRow => ({ name: "", tool: TOOLS[0].value });

/** Sends a batch of new agents' keys to `buzz-agent-host pair` on a server. */
export function AddRemoteAgentsDialog({
  agents,
  viewer,
  community,
  onClose,
  native = nativePairing,
}: {
  agents: Pick<Agents, "addRemoteAgents" | "revokeRemoteAgents">;
  viewer: string | undefined;
  community: string | undefined;
  onClose(): void;
  native?: PairingNative;
}) {
  const pairing = useMemo(() => createPairingClient(native), [native]);
  const state = useSyncExternalStore(pairing.subscribe, pairing.snapshot);
  const [open, setOpen] = useState(true);
  const [rows, setRows] = useState<AgentRow[]>(() => [newRow()]);
  const [error, setError] = useState<string>();
  const [listing, setListing] = useState<"running" | "done" | "failed">();
  const [copied, setCopied] = useState<boolean>();
  useEffect(() => () => void pairing.cancel(true), [pairing]);
  // The server already holds these agents, so a failed listing is retried
  // over the same pubkeys rather than paired again.
  const list = (added: readonly AddedAgent[]) => {
    setError(undefined);
    setListing("running");
    agents.addRemoteAgents(added).then(
      () => setListing("done"),
      (cause) => {
        setError(cause instanceof Error ? cause.message : String(cause));
        setListing("failed");
      },
    );
  };
  // Listing and config channels follow only a confirmed `complete`, once.
  const listed = useRef<readonly AddedAgent[]>(undefined);
  useEffect(() => {
    if (state.phase !== "added" || listed.current === state.agents) return;
    listed.current = state.agents;
    list(state.agents);
  });

  // A refused batch's keys still carry the owner's grants: archive them, once.
  const revoked = useRef<readonly string[]>(undefined);
  useEffect(() => {
    if (state.phase !== "refused" || revoked.current === state.revoke) return;
    revoked.current = state.revoke;
    agents
      .revokeRemoteAgents(state.revoke)
      .catch((cause) =>
        setError(
          `${state.message} Its agents couldn’t be revoked: ${cause instanceof Error ? cause.message : String(cause)}`,
        ),
      );
  });

  const names = rows.map((row) => row.name.trim());
  const ready =
    names.every(
      (name) => name && new TextEncoder().encode(name).length <= 64,
    ) && new Set(names).size === names.length;
  // Paired but not yet listed: closing now would strand the agents.
  const settling =
    state.phase === "added" && listing !== "done" && listing !== "failed";
  const editing = ["idle", "cancelled", "error", "refused", "expired"].includes(
    state.phase,
  );
  const update = (index: number, row: Partial<AgentRow>) =>
    setRows(rows.map((old, at) => (at === index ? { ...old, ...row } : old)));

  async function start() {
    setError(undefined);
    try {
      const account = await native.account();
      if (!viewer || account !== viewer)
        throw new Error(
          "Your saved Buzz account doesn’t match this account. Open the matching account first.",
        );
      if (!community) throw new Error("Connect to a community first.");
      await pairing.start(
        account,
        community,
        rows.map((row) => ({ name: row.name.trim(), tool: row.tool })),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }
  const command =
    state.phase === "qr" ? `buzz-agent-host pair '${state.uri}'` : "";

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => !next && !settling && setOpen(false)}
      onOpenChangeComplete={(next) => !next && onClose()}
      title="Add remote agents"
      description="Create agents that run on your own server with buzz-agent-host. Their keys go to the server over an encrypted pairing and aren’t kept here."
      actions={
        editing ? (
          <Button variant="prominent" disabled={!ready} onClick={start}>
            Pair server
          </Button>
        ) : state.phase === "added" ? (
          listing === "failed" ? (
            <Button variant="prominent" onClick={() => list(state.agents)}>
              Retry
            </Button>
          ) : (
            <Button disabled={settling} onClick={() => setOpen(false)}>
              Done
            </Button>
          )
        ) : (
          <Button
            onClick={() =>
              state.phase === "code" ? void pairing.deny() : setOpen(false)
            }
          >
            Cancel
          </Button>
        )
      }
    >
      {state.phase === "expired" && (
        <p role="status" className="m-0 text-body-sm">
          The pairing code expired before your server joined. Pair again to send
          these agents.
        </p>
      )}
      {editing && (
        <div className="flex flex-col gap-3">
          {rows.map((row, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity until sent.
            <div key={index} className="flex items-center gap-2">
              <div className="min-w-0 flex-1">
                <Input
                  aria-label={`Agent ${index + 1} name`}
                  value={row.name}
                  placeholder="Name"
                  maxLength={64}
                  onChange={(e) => update(index, { name: e.target.value })}
                />
              </div>
              <div className="w-36 shrink-0">
                <Select
                  label={`Agent ${index + 1} harness`}
                  variant="compact"
                  value={row.tool}
                  groups={[{ label: "Harness", options: [...TOOLS] }]}
                  onValueChange={(tool: string) => update(index, { tool })}
                />
              </div>
              {rows.length > 1 && (
                <Button
                  aria-label={`Remove agent ${index + 1}`}
                  onClick={() => setRows(rows.filter((_, at) => at !== index))}
                >
                  Remove
                </Button>
              )}
            </div>
          ))}
          {rows.length < MAX_AGENTS && (
            <Button onClick={() => setRows([...rows, newRow()])}>
              Add another agent
            </Button>
          )}
        </div>
      )}
      {state.phase === "connecting" && (
        <p role="status" className="text-body-sm text-muted">
          Creating pairing code…
        </p>
      )}
      {state.phase === "qr" && (
        <div className="flex flex-col gap-3">
          <p className="m-0 text-body-sm">On your server, run:</p>
          <code className="break-all rounded-lg bg-surface p-3 font-mono text-body-sm">
            {command}
          </code>
          <Button
            onClick={() =>
              writeClipboardText(command).then(
                () => setCopied(true),
                () => setCopied(false),
              )
            }
          >
            {copied === undefined
              ? "Copy command"
              : copied
                ? "Copied"
                : "Couldn’t copy. Try again"}
          </Button>
        </div>
      )}
      {state.phase === "code" && (
        <div className="flex flex-col gap-3">
          <p className="m-0 text-body-sm">
            Check that your server shows this code:
          </p>
          <span className="font-mono text-title font-semibold tracking-widest">
            {state.code.slice(0, 3)} {state.code.slice(3)}
          </span>
          <Button variant="prominent" onClick={() => void pairing.confirm()}>
            Codes match
          </Button>
        </div>
      )}
      {state.phase === "transferring" && (
        <p role="status" className="text-body-sm text-muted">
          Sending your agents to the server…
        </p>
      )}
      {state.phase === "cancelling" && (
        <p role="status" className="text-body-sm text-muted">
          Cancelling…
        </p>
      )}
      {state.phase === "uncertain" && (
        <p role="status" className="text-body-sm">
          The agents were sent, but the server didn’t confirm. Run{" "}
          <code>buzz-agent-host status</code> on it to check before trying
          again.
        </p>
      )}
      {state.phase === "added" && (
        <p role="status" className="text-body-sm">
          {listing === "done"
            ? `Added ${state.agents.map((agent) => agent.name).join(", ")}. Restart buzz-agent-host run on your server to bring them online.`
            : listing === "failed"
              ? "Your server has these agents, but they couldn’t be added to Buzz."
              : "Adding your agents…"}
        </p>
      )}
      {(error || state.phase === "error" || state.phase === "refused") && (
        <p role="alert" className="text-body-sm text-danger">
          {error ??
            (state.phase === "error" || state.phase === "refused"
              ? state.message
              : "")}
        </p>
      )}
    </Dialog>
  );
}
