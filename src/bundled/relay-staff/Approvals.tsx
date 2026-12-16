import { useState } from "react";
import { Badge } from "../../shared/design-system/ui/Badge";
import { Button } from "../../shared/design-system/ui/Button";
import { PreferenceRow } from "../../shared/design-system/ui/PreferenceRow";
import { SettingsGroup } from "../../shared/design-system/ui/SettingsGroup";
import {
  commandLabel,
  commandSummary,
  intentPeople,
  startReceipt,
  unsupported,
  type CommandDto,
  type CommandProposal,
  type StaffRequest,
} from "../../features/relay-staff/contract";
import { describe, useRead, useSession, useWrite } from "./session";
import { NamesSource, Person, PeopleScope, usePeople } from "./people";
import { Loaded, time } from "./ui";

export type Proposal = Extract<StaffRequest, { route: "proposeCommand" }>;
type Decision = Extract<
  StaffRequest,
  { route: "approveCommand" } | { route: "cancelCommand" }
>;

/** A fresh proposal: one command ID per user action. */
export const proposal = (command: CommandProposal): Proposal => ({
  route: "proposeCommand",
  requestId: crypto.randomUUID(),
  command,
});

export const AWAITING =
  "Proposed. It runs once a second operator approves it in Approvals.";

/**
 * The pending operator commands and the relay's signer mode. The command list
 * itself decides the write path, since the probe alone can't: `viaCommands`
 * is false when the relay lacks the command API (older relays keep the direct
 * roster and backfill routes), and when it refuses an owner-fallback operator
 * with no stored grant, who may still edit a one-signer roster directly (to
 * add its first operator). An owner-fallback operator who also holds a grant
 * gets the list and uses commands like any other operator.
 */
export function useCommands() {
  const { context, probe } = useSession();
  const [list, reload] = useRead({ route: "listCommands" }, [context]);
  const refused =
    list.state === "failed" &&
    probe.source === "owner_fallback" &&
    list.failure.category === "forbidden";
  const viaCommands =
    !refused && !(list.state === "failed" && unsupported(list.failure));
  return { list, reload, viaCommands, refused };
}

/** Pending operator commands, each with Approve and Cancel. */
export function Approvals() {
  const { context, staff, canMutate } = useSession();
  const { list, reload, refused } = useCommands();
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const write = useWrite<Decision>("commands", (outcome, sent) => {
    reload();
    if (!outcome.ok) return setError(describe(outcome.failure));
    const receipt = startReceipt(outcome.value);
    if (receipt?.outcome === "failed")
      return setError(
        `Approved, but the start failed${receipt.detail ? `: ${receipt.detail}` : "."}`,
      );
    setNotice(
      sent.route === "approveCommand" ? "Approved and run." : "Cancelled.",
    );
    if (outcome.value.intent?.pubkey === context.signer) staff.reprobe(context);
  });
  const keys =
    list.state === "ok"
      ? list.value.commands.flatMap((c) => [
          c.proposed_by,
          ...intentPeople(c.intent).map(([, pubkey]) => pubkey),
        ])
      : [];
  const names = usePeople(keys);
  const decide = (route: Decision["route"], id: string) => {
    setError("");
    setNotice("");
    write.run({ route, id });
  };

  if (refused)
    return (
      <p className="text-body-sm text-secondary">
        You are an operator by owner fallback, which the relay doesn't accept
        for approvals. Another operator on the roster can propose and approve
        commands.
      </p>
    );
  return (
    <Loaded
      read={list}
      onRetry={reload}
      unsupportedText="This relay doesn't support operator approvals yet."
    >
      {({ signers, commands }) => (
        <div className="flex flex-col gap-4">
          <div className="flex items-center gap-2">
            <p className="flex-1 text-body-sm text-secondary">
              {signers === 2
                ? "Staff changes and backfill starts need a second operator's approval."
                : "Operators act alone on this relay; commands run when proposed."}
            </p>
            <Button size="sm" variant="ghost" onClick={reload}>
              Refresh
            </Button>
          </div>
          {notice && (
            <p className="text-body-sm" role="status">
              {notice}
            </p>
          )}
          {error && (
            <p className="text-body-sm text-danger" role="alert">
              {error}
            </p>
          )}
          {commands.length === 0 ? (
            <p className="text-body-sm text-secondary">
              Nothing is waiting for approval.
            </p>
          ) : (
            <PeopleScope people={names}>
              <NamesSource />
              <ul className="flex flex-col gap-4">
                {commands.map((command) => (
                  <Pending
                    key={command.id}
                    command={command}
                    summary={commandSummary(command, names.text)}
                    mine={command.proposed_by === context.signer}
                    canMutate={canMutate}
                    working={
                      write.busy && write.frozen?.id === command.id
                        ? write.frozen.route
                        : null
                    }
                    busy={write.busy}
                    onDecide={(route) => decide(route, command.id)}
                  />
                ))}
              </ul>
            </PeopleScope>
          )}
        </div>
      )}
    </Loaded>
  );
}

function Pending({
  command,
  summary,
  mine,
  canMutate,
  working,
  busy,
  onDecide,
}: {
  command: CommandDto;
  summary: string;
  mine: boolean;
  canMutate: boolean;
  working: Decision["route"] | null;
  busy: boolean;
  onDecide(route: Decision["route"]): void;
}) {
  // Approving a rename needs the second operator's signed kind:9002, which
  // only the CLI can supply.
  const cliOnly = command.kind === "channel_rename";
  return (
    <li>
      <SettingsGroup>
        <PreferenceRow
          title={
            <span className="flex flex-wrap items-center gap-2">
              <Badge>{commandLabel(command.kind)}</Badge>
              <span>{summary}</span>
            </span>
          }
          subtitle={`Proposed ${time(command.proposed_at)}`}
          trailing={
            canMutate && (
              <span className="flex items-center gap-1">
                {!cliOnly && (
                  <Button
                    size="sm"
                    variant="prominent"
                    aria-label={`Approve ${summary}`}
                    disabled={mine || busy}
                    focusableWhenDisabled={mine || undefined}
                    title={
                      mine
                        ? "You proposed this. Another operator must approve it."
                        : undefined
                    }
                    loading={working === "approveCommand"}
                    onClick={() => onDecide("approveCommand")}
                  >
                    Approve
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`Cancel ${summary}`}
                  disabled={busy}
                  loading={working === "cancelCommand"}
                  onClick={() => onDecide("cancelCommand")}
                >
                  Cancel
                </Button>
              </span>
            )
          }
        />
        {cliOnly && (
          <p className="py-2 text-body-sm text-secondary">
            Approve with{" "}
            <code className="select-all">
              buzz operator approve {command.id}
            </code>
          </p>
        )}
        <div className="flex flex-wrap gap-4 py-2 text-body-sm">
          {intentPeople(command.intent).map(([field, pubkey]) => (
            <Person
              key={field}
              pubkey={pubkey}
              detail={
                field === "pubkey"
                  ? "target"
                  : field.replace(/_pubkey$/, "").replace(/_/g, " ")
              }
            />
          ))}
          <Person
            pubkey={command.proposed_by}
            detail={mine ? "you, proposer" : "proposer"}
          />
        </div>
      </SettingsGroup>
    </li>
  );
}
