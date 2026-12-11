// The composer's instructions control: what each addressed local agent's
// next turn here carries besides the message, read from the same functions
// its harness builds the turn with. It only shows them; each row's jump
// opens the screen that already edits that source.
import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import {
  ArrowLeftIcon,
  ArrowUpRightIcon,
  BrainIcon,
  CaretDownIcon,
  CaretRightIcon,
  CaretUpIcon,
  ChatCircleIcon,
  CloudOffIcon,
  NoteIcon,
  PuzzleIcon,
  RobotIcon,
  SlidersHorizontalIcon,
  StackIcon,
  UsersIcon,
} from "../../shared/design-system/icons";
import { Button } from "../../shared/design-system/ui/Button";
import { CountBadge } from "../../shared/design-system/ui/CountBadge";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import {
  PanelHeader,
  PanelHeaderLabel,
} from "../../shared/design-system/ui/PanelHeader";
import {
  PopoverPopup,
  PopoverRoot,
  PopoverTrigger,
} from "../../shared/design-system/ui/Popover";
import { Tabs } from "../../shared/design-system/ui/Tabs";
import {
  attachedCount,
  type InstructionBlocks,
} from "../agent-harness/instruction-blocks";
import {
  AgentsContext,
  type InstructionJump,
  useInstructionBlocks,
} from "../agents/react";
import type { SessionPlace } from "../agents/service";
import type { RelaySession } from "../relay/session";
import { WorkspaceSettings } from "../solo/WorkspaceSettings";
import styles from "./ComposerInstructions.module.css";

type Kind =
  | "canvas"
  | "agent"
  | "team"
  | "memory"
  | "plugin"
  | "conversation"
  | "base";
/** Where a row's Edit or Add goes: a host screen, or this chat's Workspace
 * settings, which open here. */
type Jump = InstructionJump | Readonly<{ kind: "canvas" }>;
type Row = Readonly<{
  id: string;
  kind: Kind;
  title: string;
  source: string;
  text: string;
  /** `verb` names what the screen does with it: Edit, or Open for memory,
   * which its agent keeps. */
  jump: Readonly<{ label: string; to: Jump; verb?: "Open" }>;
}>;
type EmptyRow = Readonly<{
  id: string;
  kind: Kind;
  text: string;
  action: Readonly<{ label: string; to: Jump }>;
}>;

/** The text as one line: Markdown heading and list marks, and the tags
 * that frame a section, dropped. */
const excerpt = (text: string) =>
  text
    .replace(/<\/?[a-z][\w-]*(?:\s[^>]*)?>/g, "")
    .split("\n")
    .map((line) => line.replace(/^#+\s*|^[-*]\s*/, "").trim())
    .filter(Boolean)
    .join(" · ");

function BlockIcon({ kind }: { kind: Kind }) {
  const props = { size: 16, "aria-hidden": true as const };
  switch (kind) {
    case "canvas":
      return <NoteIcon {...props} />;
    case "agent":
      return <RobotIcon {...props} />;
    case "team":
      return <UsersIcon {...props} />;
    case "memory":
      return <BrainIcon {...props} />;
    case "plugin":
      return <PuzzleIcon {...props} />;
    case "conversation":
      return <ChatCircleIcon {...props} />;
    case "base":
      return <SlidersHorizontalIcon {...props} />;
  }
}

/** The rows one agent's blocks give, grouped as the popover lists them. */
function rows(
  name: string,
  pubkey: string,
  read: InstructionBlocks,
  pluginName: (id: string) => string,
  canvasEditable: boolean,
) {
  const yours: Row[] = [];
  const kept: Row[] = [];
  const plugins: Row[] = [];
  const empty: EmptyRow[] = [];
  const agentSettings = {
    label: `${name}’s settings`,
    to: { kind: "agent", pubkey },
  } as const;
  const memory = {
    label: `${name}’s memory`,
    to: { kind: "memory", pubkey },
    verb: "Open",
  } as const;
  for (const block of read.blocks)
    switch (block.kind) {
      case "canvas":
        yours.push({
          id: "canvas",
          kind: "canvas",
          title: "Canvas",
          source:
            block.writer === "owner" ? "Written by you" : "Written by an agent",
          text: block.text,
          jump: { label: "Workspace settings", to: { kind: "canvas" } },
        });
        break;
      case "agent":
        yours.push({
          id: "agent",
          kind: "agent",
          title: "Agent instructions",
          source: `${name}’s settings`,
          text: block.text,
          jump: agentSettings,
        });
        break;
      case "team":
        yours.push({
          id: "team",
          kind: "team",
          title: block.teams.length > 1 ? "Teams" : "Team",
          source: block.teams.map((team) => team.name).join(", "),
          text: block.text,
          jump: {
            label: "Teams",
            to: {
              kind: "team",
              ...(block.teams[0] ? { id: block.teams[0].id } : {}),
            },
          },
        });
        break;
      case "memory":
        kept.push({
          id: "memory",
          kind: "memory",
          title: "Agent memory",
          source: "Core memory",
          text: block.text,
          jump: memory,
        });
        break;
      case "plugin":
        plugins.push({
          id: `plugin:${block.plugin}`,
          kind: "plugin",
          title: pluginName(block.plugin),
          source: "Plugin",
          text: block.text,
          jump: { label: "Plugins", to: { kind: "plugin", id: block.plugin } },
        });
        break;
      case "conversation":
        plugins.push({
          id: "conversation",
          kind: "conversation",
          title: "This conversation",
          source: `Set by ${pluginName(block.plugin)}`,
          text: block.text,
          jump: { label: "Plugins", to: { kind: "plugin", id: block.plugin } },
        });
        break;
    }
  const { owner, plugin } = read.base;
  if (owner.length)
    yours.push({
      id: "base",
      kind: "base",
      title: "Base instructions",
      source: "Customized",
      text: owner
        .map(
          ({ title, off }) => `${title}: ${off ? "turned off" : "rewritten"}`,
        )
        .join("\n"),
      jump: { label: "Agent setup", to: { kind: "base" } },
    });
  if (plugin)
    plugins.push({
      id: "base-plugin",
      kind: "base",
      title: "Base instructions",
      source: `Replaced by ${pluginName(plugin.id)}`,
      text: plugin.sections.map(({ title }) => title).join("\n"),
      jump: { label: "Plugins", to: { kind: "plugin", id: plugin.id } },
    });
  const has = (kind: Kind) => read.blocks.some((block) => block.kind === kind);
  if (read.solo && read.canvasKnown && !has("canvas") && canvasEditable)
    empty.push({
      id: "canvas",
      kind: "canvas",
      text: "No Canvas for this chat",
      action: { label: "Add", to: { kind: "canvas" } },
    });
  if (!has("agent"))
    empty.push({
      id: "agent",
      kind: "agent",
      text: "No agent instructions",
      action: { label: "Add", to: agentSettings.to },
    });
  if (!has("team"))
    empty.push({
      id: "team",
      kind: "team",
      text: "Not on a team",
      action: { label: "Add", to: { kind: "team" } },
    });
  if (read.memory === null)
    empty.push({
      id: "memory",
      kind: "memory",
      text: "No core memory yet",
      action: { label: "Open", to: memory.to },
    });
  if (!owner.length)
    empty.push({
      id: "base",
      kind: "base",
      text: "Base instructions not customized",
      action: { label: "Customize", to: { kind: "base" } },
    });
  return { yours, kept, plugins, empty };
}

/** Names as one phrase: "Honey", "Honey and Juniper", "A, B and C". */
const together = (names: readonly string[]) =>
  names.length < 3
    ? names.join(" and ")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

function GroupLabel({ children }: { children: ReactNode }) {
  return (
    <h3 className={`${styles.groupLabel} text-caption text-subtle`}>
      {children}
    </h3>
  );
}

export function ComposerInstructions({
  agents: addressed,
  place,
  session,
  scope,
  channelName,
  disabled,
}: {
  /** The addressed agents, in the order the draft names them. */
  agents: readonly Readonly<{ pubkey: string; name?: string | undefined }>[];
  place: SessionPlace;
  /** Opens this chat's Workspace settings for a Canvas; absent where the
   * composer has no relay session of its own. */
  session?: RelaySession | undefined;
  scope: string;
  channelName: string;
  disabled: boolean;
}) {
  const known = useContext(AgentsContext);
  const { agents, refresh, pluginName, open } = useInstructionBlocks(
    addressed.map((agent) => agent.pubkey),
    place,
  );
  const [shown, setShown] = useState(false);
  const [index, setIndex] = useState(0);
  const [drill, setDrill] = useState<string>();
  const [base, setBase] = useState(false);
  const [workspace, setWorkspace] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const rowButtons = useRef(new Map<string, HTMLButtonElement>());
  const returnTo = useRef<string>(undefined);
  // Drilling in and Back each replace the focused button, so focus moves to
  // Back, then returns to the row it came from.
  useEffect(() => {
    if (drill) back.current?.focus();
    else if (returnTo.current) {
      rowButtons.current.get(returnTo.current)?.focus();
      returnTo.current = undefined;
    }
  }, [drill]);
  if (!open || !agents.length) return null;
  const nameOf = (pubkey: string) =>
    addressed.find((agent) => agent.pubkey === pubkey)?.name ||
    known?.find(pubkey)?.name ||
    "This agent";
  const canvasEditable = !!session?.canvas?.available && !place.root;
  const listed = agents.map((agent) => {
    const name = nameOf(agent.pubkey);
    return {
      ...agent,
      name,
      count: agent.blocks ? attachedCount(agent.blocks) : undefined,
      rows:
        agent.blocks &&
        rows(name, agent.pubkey, agent.blocks, pluginName, canvasEditable),
    };
  });
  const first = listed[0];
  const current = listed[Math.min(index, listed.length - 1)] ?? first;
  if (!first || !current) return null;
  // The trigger speaks for every listed agent; agents on other devices have
  // no count to add.
  const local = listed.filter((agent) => agent.count !== undefined);
  const total = local.reduce((sum, agent) => sum + (agent.count ?? 0), 0);
  const localNames = together(local.map((agent) => agent.name));
  const label = !local.length
    ? listed.length === 1
      ? `${first.name} runs on another device`
      : `${together(listed.map((agent) => agent.name))} run on other devices`
    : total
      ? `${total} instruction block${total === 1 ? "" : "s"} for ${localNames}`
      : `No extra instructions for ${localNames}`;
  const all = current.rows && [
    ...current.rows.yours,
    ...current.rows.kept,
    ...current.rows.plugins,
  ];
  const block = drill ? all?.find((row) => row.id === drill) : undefined;
  const title = block ? block.title : `Instructions for ${current.name}`;
  const go = (to: Jump) => {
    setShown(false);
    if (to.kind === "canvas") setWorkspace(true);
    else open(to);
  };
  const jumpButton = (jump: Row["jump"]) =>
    jump.to.kind === "canvas" && !canvasEditable ? null : (
      <Button
        variant="subtle"
        size="sm"
        type="button"
        onClick={() => go(jump.to)}
      >
        {jump.verb ?? "Edit"} in {jump.label}
        <ArrowUpRightIcon size={14} aria-hidden="true" />
      </Button>
    );
  const row = (item: Row) => (
    <button
      key={item.id}
      type="button"
      className={styles.row}
      ref={(node) => {
        if (node) rowButtons.current.set(item.id, node);
        else rowButtons.current.delete(item.id);
      }}
      onClick={() => {
        returnTo.current = item.id;
        setDrill(item.id);
      }}
    >
      <span className={styles.rowIcon}>
        <BlockIcon kind={item.kind} />
      </span>
      <span className={styles.rowText}>
        <span className={styles.rowTitle}>
          <span className="text-body-sm font-medium">{item.title}</span>
          <span className="text-caption text-subtle">{item.source}</span>
        </span>
        <span className={`${styles.ellipsis} text-body-sm text-subtle`}>
          {excerpt(item.text)}
        </span>
      </span>
      <CaretRightIcon size={16} aria-hidden="true" className={styles.chevron} />
    </button>
  );
  return (
    <>
      <PopoverRoot
        open={shown && !disabled}
        onOpenChange={(next) => {
          setShown(next);
          if (!next) return;
          setDrill(undefined);
          setBase(false);
          // Open on the first agent that has something to show.
          setIndex(
            Math.max(
              0,
              listed.findIndex((agent) => agent.count),
            ),
          );
          refresh();
        }}
      >
        <span className={styles.badgeAnchor}>
          <PopoverTrigger
            disabled={disabled}
            render={
              <IconButton
                ref={trigger}
                size="toolbar"
                type="button"
                disabled={disabled}
                data-selected={shown ? "" : undefined}
                aria-label={label}
                title={label}
                icon={
                  <StackIcon
                    size={18}
                    aria-hidden="true"
                    className={total ? undefined : styles.muted}
                  />
                }
              />
            }
          />
          {!!total && (
            <span className={styles.badge} aria-hidden="true">
              <CountBadge count={total} label={label} placement="corner" />
            </span>
          )}
        </span>
        <PopoverPopup
          side="top"
          align="end"
          size="wide"
          padding="none"
          anchor={() => trigger.current?.closest("form") ?? trigger.current}
          aria-label={title}
        >
          <div className={styles.popover}>
            <PanelHeader
              variant="card"
              navigation={
                block ? (
                  <IconButton
                    ref={back}
                    size="sm"
                    aria-label="Back to all instructions"
                    title="Back"
                    icon={<ArrowLeftIcon size={16} />}
                    onClick={() => setDrill(undefined)}
                  />
                ) : undefined
              }
              title={<PanelHeaderLabel title={title} />}
            />
            {!block && listed.length > 1 && (
              <div className={styles.switcher}>
                <Tabs
                  label="Agent"
                  variant="segmented"
                  size="sm"
                  value={String(listed.indexOf(current))}
                  items={listed.map((agent, at) => ({
                    value: String(at),
                    label:
                      agent.count === undefined
                        ? agent.name
                        : `${agent.name} · ${agent.count}`,
                  }))}
                  onValueChange={(value) => setIndex(Number(value))}
                />
              </div>
            )}
            <div className={styles.body}>
              {block ? (
                <div className={styles.detail}>
                  <p className="text-caption text-subtle">{block.source}</p>
                  <section
                    className={styles.preview}
                    aria-label={`${block.title} text`}
                    // biome-ignore lint/a11y/noNoninteractiveTabindex: The scroll owner must support keyboard scrolling.
                    tabIndex={0}
                  >
                    <p className={`${styles.blockText} text-body-sm`}>
                      {block.text}
                    </p>
                  </section>
                  <div className={styles.detailActions}>
                    {jumpButton(block.jump)}
                  </div>
                </div>
              ) : !current.rows ? (
                <div className={styles.remote}>
                  <span className={styles.remoteIcon}>
                    <CloudOffIcon size={18} aria-hidden="true" />
                  </span>
                  <p className="text-body-sm text-subtle">
                    {current.name} runs on another device. Its instructions are
                    put together there, so this device can’t list them.
                  </p>
                </div>
              ) : (
                <div className={styles.groups}>
                  {current.rows.yours.length > 0 && (
                    <section className={styles.group}>
                      <GroupLabel>Set by you</GroupLabel>
                      {current.rows.yours.map(row)}
                    </section>
                  )}
                  {current.rows.kept.length > 0 && (
                    <section className={styles.group}>
                      <GroupLabel>Kept by {current.name}</GroupLabel>
                      {current.rows.kept.map(row)}
                    </section>
                  )}
                  {current.rows.plugins.length > 0 && (
                    <section className={styles.group}>
                      <GroupLabel>From plugins</GroupLabel>
                      {current.rows.plugins.map(row)}
                    </section>
                  )}
                  {current.rows.empty.length > 0 && (
                    <section className={styles.group}>
                      <GroupLabel>Not set</GroupLabel>
                      {current.rows.empty.map((item) => (
                        <div key={item.id} className={styles.emptyRow}>
                          <span className={styles.rowIcon} data-muted="">
                            <BlockIcon kind={item.kind} />
                          </span>
                          <span
                            className={`${styles.ellipsis} text-body-sm text-subtle`}
                          >
                            {item.text}
                          </span>
                          <Button
                            variant="ghost"
                            size="xs"
                            type="button"
                            aria-label={`${item.action.label}: ${item.text}`}
                            onClick={() => go(item.action.to)}
                          >
                            {item.action.label}
                          </Button>
                        </div>
                      ))}
                    </section>
                  )}
                </div>
              )}
            </div>
            {!block && current.blocks && (
              <div className={styles.footer}>
                <button
                  type="button"
                  className={styles.disclosure}
                  aria-expanded={base}
                  onClick={() => setBase(!base)}
                >
                  <span className="text-body-sm">
                    {base ? "Hide" : "Show"} base Buzz instructions
                  </span>
                  {base ? (
                    <CaretUpIcon size={14} aria-hidden="true" />
                  ) : (
                    <CaretDownIcon size={14} aria-hidden="true" />
                  )}
                </button>
                {base && (
                  <section
                    className={styles.preview}
                    aria-label="Base Buzz instructions"
                    // biome-ignore lint/a11y/noNoninteractiveTabindex: The scroll owner must support keyboard scrolling.
                    tabIndex={0}
                  >
                    <p className={`${styles.blockText} text-body-sm`}>
                      {current.blocks.composeBase()}
                    </p>
                  </section>
                )}
              </div>
            )}
          </div>
        </PopoverPopup>
      </PopoverRoot>
      {workspace && session && (
        <WorkspaceSettings
          session={session}
          scope={scope}
          target={{
            kind: "chat",
            id: place.channelId,
            name: channelName,
          }}
          finalFocus={trigger}
          close={() => {
            setWorkspace(false);
            // The Canvas may have changed: read it again.
            refresh();
          }}
        />
      )}
    </>
  );
}
