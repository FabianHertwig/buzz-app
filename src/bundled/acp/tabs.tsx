// An ACP agent's settings: a preset or a typed command, its args and env, and
// the screen where the owner confirms the exact launch before it can run.
import {
  type FocusEvent,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { Transcript } from "../../features/agents/activity-transcript";
import { AgentSaveButton } from "../../features/agents/AgentSaveButton";
import { AgentInstructions } from "../../features/agents/AgentInstructions";
import { useOpenTranscript } from "../../features/agents/OpenedConversation";
import { TranscriptPanel } from "../../features/agents/TranscriptPanel";
import type {
  AgentCreateProps,
  AgentViewProps,
} from "../../features/agents/service";
import { PanelSubview } from "../../features/panels/PanelSubview";
import { useClockFormat } from "../../shared/clock-preference";
import { formatItemTimestamp } from "../../shared/datetime";
import { Button } from "../../shared/design-system/ui/Button";
import { Dialog } from "../../shared/design-system/ui/Dialog";
import { Field } from "../../shared/design-system/ui/Field";
import { Input } from "../../shared/design-system/ui/Input";
import { Select } from "../../shared/design-system/ui/Select";
import { Textarea } from "../../shared/design-system/ui/Textarea";
import {
  approve,
  approved,
  type Config,
  problems,
  config as readConfig,
  isPath,
  shownValue,
  withPreset,
} from "./config";
import { READY } from "./harness";
import { type ModelCache, picks } from "./models";
import { CUSTOM, preset, PRESETS } from "./presets";

/** Said above a transcript the harness could load only part of. */
const MISSING =
  "Some earlier sessions of this conversation can no longer be read, so this history is incomplete.";

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const PRESET_GROUPS = [
  {
    label: "",
    options: [
      ...PRESETS.map(({ id, title, verified }) => ({
        value: id,
        label: verified ? title : `${title} (unverified)`,
      })),
      { value: CUSTOM, label: "Custom command" },
    ],
  },
];

type Row = Readonly<{ name: string; value: string }>;
const rowsOf = (env: Config["env"]): Row[] =>
  Object.entries(env).map(([name, value]) => ({ name, value }));
const replaced = (rows: readonly Row[], at: number, row: Row) =>
  rows.map((old, index) => (index === at ? row : old));
/** What an env row is called to a screen reader: its place, and its name
 * once it has one. Draft rows can share a name. */
const rowLabel = ({ name }: Row, index: number) =>
  `variable ${index + 1}${name.trim() ? ` (${name.trim()})` : ""}`;
/** The launch fields whose problems wait until the owner leaves them. */
type Part = "command" | "args" | "env" | "workspace";
/** A launch with nothing wrong, to check one field at a time against. */
const SOUND = { command: "harness", args: [], env: {}, workspace: "~/" };
/** `value`'s problems in its `part` alone. */
const problemsIn = (value: Config, part: Part) =>
  problems({ ...value, ...SOUND, [part]: value[part] });
/** What the rows would lose on save: a value with no name, or a name set
 * twice. */
function rowProblems(rows: readonly Row[]): string[] {
  const names = rows.map(({ name }) => name.trim()).filter(Boolean);
  return [
    ...(rows.some(({ name, value }) => !name.trim() && value)
      ? ["Name every variable that has a value."]
      : []),
    ...[...new Set(names.filter((name, i) => names.indexOf(name) !== i))].map(
      // Named as `problems` names it, so the two messages merge.
      (name) => `\`${isPath(name) ? "PATH" : name}\` is set more than once.`,
    ),
  ];
}
const envOf = (rows: readonly Row[]) =>
  Object.fromEntries(
    rows.filter(({ name }) => name.trim()).map((r) => [r.name.trim(), r.value]),
  );

/** Whether the stored config's approval covers its launch as saved. */
function useApproved(value: Config) {
  const [current, setCurrent] = useState(false);
  const key = JSON.stringify(value);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `value` follows `key`.
  useEffect(() => {
    let live = true;
    approved(value).then((ok) => live && setCurrent(ok));
    return () => {
      live = false;
    };
  }, [key]);
  return current;
}

/** The exact launch, as the owner confirms it: argv, workspace, env names, and
 * the value of `PATH` only. */
export function Confirmation({ value }: Readonly<{ value: Config }>) {
  const names = Object.keys(value.env).sort();
  return (
    <dl className="grid gap-2">
      <dt>Runs</dt>
      <dd>
        <code>{JSON.stringify([value.command, ...value.args])}</code>
      </dd>
      <dt>In</dt>
      <dd>
        <code>{JSON.stringify(value.workspace)}</code>
      </dd>
      <dt>Environment</dt>
      <dd>
        {names.length === 0
          ? "No extra variables."
          : names.map((name) => {
              const shown = shownValue(name, value.env[name] ?? "");
              return (
                <div key={name}>
                  <code>{shown === undefined ? name : `${name}=${shown}`}</code>
                </div>
              );
            })}
      </dd>
    </dl>
  );
}

const DEFAULT = "";
const SCOPE_GROUPS = [
  {
    label: "",
    options: [
      { value: "thread", label: "Each thread is its own session" },
      { value: "channel", label: "A channel's messages share one session" },
    ],
  },
];

/** One conversation in the History list. */
export type Conversation = Readonly<{
  key: string;
  channelId: string;
  root?: string;
  at: number;
  status?: "Working" | "Idle";
  /** The live session's id, which a transcript shows while it works. */
  session?: string;
  title?: string;
  /** Whether a transcript can be read: a saved or live harness session. */
  replayable: boolean;
}>;

/** What the tabs read from and ask of the runtime. */
export type TabsRuntime = Readonly<{
  subscribe(listener: () => void): () => void;
  conversations(agent: string): readonly Conversation[];
  /** Whether the agent's harness can replay its sessions; undefined until
   * known. */
  replays(agent: string): boolean | undefined;
  transcript(
    agent: string,
    key: string,
    signal: AbortSignal,
  ): Promise<(Transcript & { missing?: number }) | undefined>;
}>;

/** The model and effort pickers for `value`'s launch, from what its sessions
 * and Check have offered. A launch nothing has run yet offers only the
 * harness's own. */
function ModelFields({
  value,
  cache,
  onChange,
  disabled,
}: Readonly<{
  value: Config;
  cache: ModelCache;
  onChange(value: Config): void;
  disabled: boolean;
}>) {
  useSyncExternalStore(cache.subscribe, cache.snapshot);
  const { models } = picks(cache, value);
  const known = models.some((model) => model.id === value.model);
  const efforts = models.find((model) => model.id === value.model)?.efforts;
  const options = [
    { value: DEFAULT, label: "Harness default" },
    ...(value.model && !known
      ? [{ value: value.model, label: value.model }]
      : []),
    ...models.map((model) => ({ value: model.id, label: model.label })),
  ];
  return (
    <>
      <Select
        label="Model"
        variant="field"
        value={value.model}
        disabled={disabled}
        groups={[{ label: "", options }]}
        onValueChange={(model) => onChange({ ...value, model, effort: "" })}
      />
      {efforts && efforts.length > 0 && (
        <Select
          label="Thinking"
          variant="field"
          value={value.effort}
          disabled={disabled}
          groups={[
            {
              label: "",
              options: [
                { value: DEFAULT, label: "Harness default" },
                ...efforts.map((e) => ({ value: e.id, label: e.label })),
              ],
            },
          ]}
          onValueChange={(effort) => onChange({ ...value, effort })}
        />
      )}
    </>
  );
}

export function createTabs({
  check,
  cache,
  runtime,
}: Readonly<{
  /** Starts the saved, confirmed harness once and says what it found. */
  check(config: Config): Promise<string>;
  cache: ModelCache;
  runtime: TabsRuntime;
}>) {
  /** The New agent dialog's part: harness, command, workspace and
   * instructions. The command is confirmed later, in Settings. */
  function Create({
    config: raw,
    onChange,
    disabled,
  }: AgentCreateProps<Config>) {
    const value = readConfig(raw);
    return (
      <div className="grid gap-4">
        <Select
          label="Harness"
          variant="field"
          value={value.preset}
          disabled={disabled}
          groups={PRESET_GROUPS}
          onValueChange={(id) => onChange(withPreset(value, id))}
        />
        <Field
          label="Command"
          description="You confirm the exact command in the agent's settings before it runs."
        >
          <Input
            value={value.command}
            disabled={disabled}
            onValueChange={(command) =>
              onChange({ ...value, command, preset: CUSTOM })
            }
          />
        </Field>
        <Field label="Workspace" description="The folder the harness works in.">
          <Input
            value={value.workspace}
            disabled={disabled}
            onValueChange={(workspace) => onChange({ ...value, workspace })}
          />
        </Field>
        <AgentInstructions
          value={value.instructions}
          disabled={disabled}
          onChange={(instructions) => onChange({ ...value, instructions })}
        />
      </div>
    );
  }

  /** The compact model field: a new draft has no confirmed launch yet, so it
   * shows the harness's own. */
  function CreateModel({
    config: raw,
    onChange,
    disabled,
  }: AgentCreateProps<Config>) {
    return (
      <ModelFields
        value={readConfig(raw)}
        cache={cache}
        onChange={onChange}
        disabled={disabled}
      />
    );
  }

  const argvOf = (text: string) => (text === "" ? [] : text.split("\n"));

  function SettingsTab({
    agent,
    save,
    settingsHost,
    settingsSection,
  }: AgentViewProps<Config>) {
    const form = useId();
    // Split, Identity has who it is and Settings how it runs.
    const identity = settingsSection !== "runtime";
    const launch = settingsSection !== "identity";
    const saved = readConfig(agent.config);
    const [draft, setDraft] = useState(saved);
    const [rows, setRows] = useState(() => rowsOf(saved.env));
    // Untouched, the stored argv stays exact, so one the box can't show is refused.
    const [args, setArgs] = useState<string>();
    // A config changed elsewhere replaces each field the owner hasn't touched.
    const [base, setBase] = useState(saved);
    const same = (a: unknown, b: unknown) =>
      JSON.stringify(a) === JSON.stringify(b);
    if (!same(base, saved)) {
      setBase(saved);
      setDraft((value) => {
        const next: Record<string, unknown> = { ...value };
        for (const [key, was] of Object.entries(base))
          if (same(next[key], was)) next[key] = saved[key as keyof Config];
        return next as Config;
      });
      if (same(envOf(rows), base.env)) setRows(rowsOf(saved.env));
      if (args !== undefined && same(argvOf(args), base.args))
        setArgs(undefined);
    }
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const [confirming, setConfirming] = useState(false);
    const [confirmError, setConfirmError] = useState("");
    const [checking, setChecking] = useState(false);
    const [checked, setChecked] = useState<{ ready: boolean; text: string }>();
    // An edited field's problems wait until the owner leaves it or saves.
    const [left, setLeft] = useState<ReadonlySet<Part>>(new Set());
    const [submitted, setSubmitted] = useState(false);
    // Focus moving within a field's group doesn't leave it.
    const leave = (part: Part) => (event: FocusEvent) => {
      if (event.currentTarget.contains(event.relatedTarget as Node | null))
        return;
      if (!left.has(part)) setLeft(new Set([...left, part]));
    };
    // The env control to focus once rows re-render, after Add or Remove.
    const env = useRef<HTMLFieldSetElement>(null);
    const [focusing, setFocusing] = useState<string>();
    useEffect(() => {
      if (focusing === undefined) return;
      env.current?.querySelector<HTMLElement>(focusing)?.focus();
      setFocusing(undefined);
    }, [focusing]);
    // A preset switch needs a new confirmation, even back to the same command.
    const [reset, setReset] = useState(false);
    const current = useApproved(saved) && !reset;
    const edited: Config = {
      ...draft,
      approval: reset ? "" : saved.approval,
      args: args === undefined ? saved.args : argvOf(args),
      env: envOf(rows),
      workspace: draft.workspace.trim(),
    };
    const configChanged = JSON.stringify(edited) !== JSON.stringify(saved);
    const changed = configChanged || Boolean(settingsHost?.pendingSave);
    // One duplicate can break both checks, so each message shows once.
    const found = [...new Set([...problems(edited), ...rowProblems(rows)])];
    // Until then the field counts as saved, so stored problems show at once.
    const counted = (part: Part) => submitted || left.has(part);
    const shown = {
      ...edited,
      command: counted("command") ? edited.command : saved.command,
      args: counted("args") ? edited.args : saved.args,
      env: counted("env") ? edited.env : saved.env,
      workspace: counted("workspace") ? edited.workspace : saved.workspace,
    };
    const errorIn = (part: Part) =>
      [
        ...new Set([
          ...problemsIn(shown, part),
          ...(part === "env" && counted("env") ? rowProblems(rows) : []),
        ]),
      ].join(" ");
    const launchChanged =
      JSON.stringify([
        edited.command,
        edited.args,
        edited.env,
        edited.workspace,
      ]) !==
      JSON.stringify([saved.command, saved.args, saved.env, saved.workspace]);
    const run = async (work: () => Promise<void>) => {
      setBusy(true);
      setError("");
      try {
        await work();
      } catch (reason) {
        setError(message(reason));
      } finally {
        setBusy(false);
      }
    };
    // Saving a launch the owner hasn't confirmed drops the approval.
    const submit = () => {
      setSubmitted(true);
      // A Check still running would report on a launch no longer saved.
      // Identity hides the launch, so its problems can't block saving there.
      if ((launch && found.length > 0) || checking) return;
      // Arguments typed while it saves stay a draft.
      const submittedArgs = args;
      return run(async () => {
        await save(
          (await approved(edited)) ? edited : { ...edited, approval: "" },
        );
        setChecked(undefined);
        setArgs((current) => (current === submittedArgs ? undefined : current));
        setReset(false);
        setSubmitted(false);
        setLeft(new Set());
      });
    };
    const closeDialog = () => {
      setConfirming(false);
      setConfirmError("");
    };
    // Its failure stays in the dialog, where Confirm can be tried again.
    const confirm = async () => {
      setBusy(true);
      setConfirmError("");
      try {
        await save(await approve(saved));
        setConfirming(false);
      } catch (reason) {
        setConfirmError(message(reason));
      } finally {
        setBusy(false);
      }
    };
    const runCheck = async () => {
      setChecking(true);
      setChecked(undefined);
      try {
        const text = await check(saved);
        setChecked({ ready: text === READY, text });
      } catch (reason) {
        setChecked({ ready: false, text: message(reason) });
      } finally {
        setChecking(false);
      }
    };
    const removeRow = (index: number) => {
      const next = rows.filter((_, i) => i !== index);
      setRows(next);
      // The row that took its place, else the one before, else Add.
      const target = Math.min(index, next.length - 1);
      setFocusing(
        target < 0 ? "[data-env-add]" : `[data-env-remove="${target}"]`,
      );
    };
    return (
      <form
        id={form}
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        {identity && settingsHost?.typeControl?.(configChanged)}
        {launch && (
          <>
            {!saved.command && preset(saved.preset) && (
              <p role="status">
                Set up on this device: choose{" "}
                <Button
                  variant="ghost"
                  onClick={() => {
                    const next = withPreset(edited, saved.preset);
                    setDraft(next);
                    setArgs(next.args.join("\n"));
                    setReset(true);
                  }}
                >
                  Use {preset(saved.preset)?.title}
                </Button>{" "}
                to fill in its command, then save and confirm it.
              </p>
            )}
            <Select
              label="Harness"
              variant="field"
              value={draft.preset}
              groups={PRESET_GROUPS}
              onValueChange={(id) => {
                const next = withPreset(edited, id);
                setDraft(next);
                setArgs(next.args.join("\n"));
                setReset(true);
              }}
            />
            <Field
              label="Command"
              description="A program on your PATH or an absolute path. It runs without a shell."
              error={errorIn("command")}
            >
              <Input
                value={draft.command}
                onBlur={leave("command")}
                onValueChange={(command) =>
                  setDraft({ ...draft, command, preset: CUSTOM })
                }
              />
            </Field>
            <Field
              label="Arguments"
              description="One argument per line."
              error={errorIn("args")}
            >
              <Textarea
                value={args ?? saved.args.join("\n")}
                onBlur={leave("args")}
                onChange={(event) => {
                  setArgs(event.target.value);
                  setDraft({ ...draft, preset: CUSTOM });
                }}
              />
            </Field>
            <fieldset ref={env} className="grid gap-2" onBlur={leave("env")}>
              <legend>Environment</legend>
              <p>
                Extra variables for the harness. Values are hidden, except PATH.
              </p>
              {rows.map((row, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity but their place.
                <div key={index} className="flex gap-2">
                  <Input
                    aria-label={`Name of ${rowLabel(row, index)}`}
                    data-env-name={index}
                    value={row.name}
                    onValueChange={(name) =>
                      setRows(replaced(rows, index, { ...row, name }))
                    }
                  />
                  <Input
                    aria-label={`Value of ${rowLabel(row, index)}`}
                    type={isPath(row.name.trim()) ? "text" : "password"}
                    value={row.value}
                    onValueChange={(value) =>
                      setRows(replaced(rows, index, { ...row, value }))
                    }
                  />
                  <Button
                    aria-label={`Remove ${rowLabel(row, index)}`}
                    data-env-remove={index}
                    onClick={() => removeRow(index)}
                  >
                    Remove
                  </Button>
                </div>
              ))}
              <div>
                <Button
                  data-env-add=""
                  onClick={() => {
                    setRows([...rows, { name: "", value: "" }]);
                    setFocusing(`[data-env-name="${rows.length}"]`);
                  }}
                >
                  Add variable
                </Button>
              </div>
              {errorIn("env") && (
                <p role="alert" className="buzz-field-error">
                  {errorIn("env")}
                </p>
              )}
            </fieldset>
            <Field
              label="Workspace"
              description="The folder the harness works in. Use ~/ for your home folder."
              error={errorIn("workspace")}
            >
              <Input
                value={draft.workspace}
                onBlur={leave("workspace")}
                onValueChange={(workspace) => setDraft({ ...draft, workspace })}
              />
            </Field>
          </>
        )}
        {identity && (
          <ModelFields
            value={edited}
            cache={cache}
            disabled={false}
            onChange={({ model, effort }) =>
              setDraft({ ...draft, model, effort })
            }
          />
        )}
        {launch && (
          <Select
            label="Sessions"
            variant="field"
            value={draft.scope}
            groups={SCOPE_GROUPS}
            onValueChange={(scope) =>
              setDraft({
                ...draft,
                scope: scope === "channel" ? "channel" : "thread",
              })
            }
          />
        )}
        {identity && (
          <AgentInstructions
            value={draft.instructions}
            disabled={false}
            description="Sent ahead of the first message of every session."
            onChange={(instructions) => setDraft({ ...draft, instructions })}
          />
        )}
        {error && (
          <p role="alert" className="buzz-field-error">
            {error}
          </p>
        )}
        {launch && (
          <>
            <p>
              The harness also loads the MCP servers in its own configuration,
              next to the Buzz tools.
            </p>
            <p>
              {launchChanged
                ? "You changed the command. After you save, confirm it again before the agent can run."
                : current
                  ? "You confirmed this command."
                  : "This command needs your confirmation before the agent can run."}
            </p>
            {checked &&
              (checked.ready ? (
                <p role="status">{checked.text}</p>
              ) : (
                <p role="alert" className="buzz-field-error">
                  Check failed: {checked.text}
                </p>
              ))}
            <div className="flex gap-2">
              <Button
                disabled={
                  configChanged || current || problems(saved).length > 0
                }
                // Confirming disables it, and focus comes back here from the dialog.
                focusableWhenDisabled
                onClick={() => setConfirming(true)}
              >
                Confirm command
              </Button>
              <Button
                loading={checking}
                disabled={configChanged || !current || busy}
                onClick={runCheck}
              >
                Check
              </Button>
            </div>
            {confirming && (
              <Dialog
                open
                preventClose={busy}
                onOpenChange={(open) => {
                  if (!open) closeDialog();
                }}
                title="Run this command?"
                description="This agent runs exactly this, with your permissions, each time it starts."
                actions={
                  <>
                    <Button disabled={busy} onClick={closeDialog}>
                      Cancel
                    </Button>
                    <Button
                      variant="prominent"
                      loading={busy}
                      onClick={confirm}
                    >
                      Confirm
                    </Button>
                  </>
                }
              >
                <Confirmation value={saved} />
                {confirmError && (
                  <p role="alert" className="buzz-field-error">
                    Couldn't save your confirmation: {confirmError}
                  </p>
                )}
              </Dialog>
            )}
          </>
        )}
        <AgentSaveButton
          form={form}
          saving={busy}
          disabled={!changed || checking}
          dirty={changed}
        />
      </form>
    );
  }

  /** The agent's conversations on this device, each with its transcript
   * when the harness can replay it. */
  function HistoryTab({
    agent,
    conversation,
    initialTranscript,
    close,
    openConversation,
  }: AgentViewProps<Config>) {
    useClockFormat();
    const rows = useSyncExternalStore(runtime.subscribe, () =>
      runtime.conversations(agent.key),
    );
    const replays = useSyncExternalStore(runtime.subscribe, () =>
      runtime.replays(agent.key),
    );
    const label = (row: Conversation) =>
      row.title ||
      `${row.channelId.slice(0, 8)} · ${row.root ? `thread ${row.root.slice(0, 8)}` : "channel"}`;
    // The conversation the agent was opened from: its thread, else its channel.
    const at = (root?: string) =>
      rows.find(
        (row) =>
          row.replayable &&
          row.channelId === conversation?.channelId &&
          row.root === root,
      );
    const from = conversation && (at(conversation.rootId) ?? at());
    const transcript = useOpenTranscript(
      conversation,
      label,
      initialTranscript && { initial: from, ...initialTranscript },
      close,
    );
    const shown = transcript.open;
    const open = shown?.key;
    // Read again once the open conversation's session changes, and as its
    // work starts and ends: never on a timer, since each read starts a
    // harness process.
    const openRow = rows.find((row) => row.key === open);
    const working = openRow?.status === "Working";
    return (
      <>
        {rows.length ? (
          <fieldset aria-label="Conversations" className="grid gap-2">
            {replays === false && (
              <p>This harness can't replay its transcripts.</p>
            )}
            <ul className="grid gap-1">
              {rows.map((row) => (
                <li key={row.key} className="flex items-center gap-2">
                  <span className="grow">
                    {label(row)}
                    {row.status ? ` · ${row.status}` : ""} ·{" "}
                    {formatItemTimestamp(row.at / 1000, { withTime: true })}
                  </span>
                  {replays !== false && row.replayable && (
                    <Button
                      variant="ghost"
                      onClick={() => transcript.show(row)}
                    >
                      Transcript
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          </fieldset>
        ) : (
          <p>No conversations on this device yet.</p>
        )}
        {shown && (
          <PanelSubview
            title={label(shown)}
            backLabel="Back to profile"
            onBack={transcript.back}
          >
            <TranscriptPanel
              agent={agent}
              read={(signal) =>
                runtime.transcript(agent.key, shown.key, signal)
              }
              readKey={`${agent.key}\u0000${shown.key}`}
              readAgain={openRow?.session ?? ""}
              working={working}
              refreshWhileWorking={false}
              openConversation={openConversation}
              reading="Reading the transcript…"
              failed="Could not read the transcript"
              missing={<p>This harness can't replay its transcripts.</p>}
              notes={(transcript) =>
                !!transcript.missing && (
                  <p className="m-0 text-body-sm text-subtle">{MISSING}</p>
                )
              }
            />
          </PanelSubview>
        )}
      </>
    );
  }

  return { Create, CreateModel, SettingsTab, HistoryTab };
}
