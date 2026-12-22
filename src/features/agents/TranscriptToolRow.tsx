import { memo, useCallback, useMemo, type ReactNode } from "react";
import {
  BulbIcon,
  EyeIcon,
  GlobeIcon,
  MagnifyingGlassIcon,
  PencilSimpleIcon,
  ShieldIcon,
  TerminalWindowIcon,
  TrashIcon,
  WarningCircleIcon,
  WrenchIcon,
} from "../../shared/design-system/icons/index";
import { Badge } from "../../shared/design-system/ui/Badge";
import {
  buzzToolTitle,
  type ToolItem,
  type TranscriptItem,
} from "./activity-transcript";
import styles from "./ActivityTranscript.module.css";
import { TranscriptDiffBlock } from "./TranscriptDiffBlock";
import {
  computeDiffSummary,
  countFailedChildren,
  extractFailureSummary,
  humanizeTool,
  isToolOwnFailure,
  isToolRunning,
} from "./transcript-presentation";
import {
  Caret,
  CodePanel,
  DiffCounts,
  Disclosure,
  duration,
  known,
  Stamp,
} from "./transcript-primitives";

const ICONS: Record<string, typeof WrenchIcon> = {
  execute: TerminalWindowIcon,
  read: EyeIcon,
  edit: PencilSimpleIcon,
  delete: TrashIcon,
  move: PencilSimpleIcon,
  search: MagnifyingGlassIcon,
  fetch: GlobeIcon,
  think: BulbIcon,
};

const STATUS_BADGE: Record<string, string | undefined> = {
  pending: "Pending",
  in_progress: "Running",
  failed: "Failed",
  terminated: "Terminated",
  yielded: "Yielded",
};

function ToolInput({ text }: { text: string }) {
  const content: ReactNode[] = [];
  let end = 0;
  for (const match of text.matchAll(/\btools\.[A-Za-z_$][\w$]*(?=\s*\()/g)) {
    content.push(
      text.slice(end, match.index),
      <span key={match.index} className="text-accent">
        {match[0]}
      </span>,
    );
    end = match.index + match[0].length;
  }
  content.push(text.slice(end));
  return <pre className={`${styles.mono} ${styles.pre}`}>{content}</pre>;
}

/** Lossless raw details for any tool call: full command/title/path, input, diffs, output, nested children. */
function ToolDetailBody({
  item,
  renderChild,
}: {
  item: ToolItem;
  renderChild: (child: TranscriptItem) => ReactNode;
}) {
  const diffSummary = useMemo(() => computeDiffSummary(item), [item]);
  const humanized = useMemo(() => humanizeTool(item), [item]);
  const elapsed =
    item.completedAt !== undefined && item.completedAt > item.at
      ? item.completedAt - item.at
      : undefined;

  const redundantCommandInput = useMemo(() => {
    if (!item.input || item.input === "{}") return true;
    try {
      const parsed = JSON.parse(item.input) as Record<string, unknown>;
      const keys = Object.keys(parsed);
      return (
        keys.length === 1 &&
        keys[0] === "command" &&
        typeof parsed.command === "string" &&
        item.title.includes(parsed.command)
      );
    } catch {
      return false;
    }
  }, [item.input, item.title]);

  // Show the raw title whenever summarizing shortened or renamed it, so full
  // commands, search queries, paths and line ranges are always reachable.
  const displayedSummary = humanized.target
    ? `${humanized.verb} ${humanized.target}`
    : humanized.verb;
  const showRawTitle =
    Boolean(item.title) &&
    (!diffSummary.hunks.length || item.kind !== "edit") &&
    (item.kind === "execute" ||
      item.title.includes("\n") ||
      Boolean(buzzToolTitle(item)) ||
      Boolean(humanized.rawName) ||
      item.title.trim() !== displayedSummary);

  const hasStructuredDiff = diffSummary.hunks.length > 0;
  const ownFailed = isToolOwnFailure(item);
  const showInput =
    Boolean(item.input) && item.input !== "{}" && !redundantCommandInput;
  const missingPaths = item.paths.filter(
    (path) =>
      path &&
      !(showRawTitle && item.title.includes(path)) &&
      !(showInput && !hasStructuredDiff && item.input.includes(path)) &&
      !diffSummary.hunks.some((diff) => diff.path === path),
  );
  const outputPanel = item.output ? (
    <CodePanel
      title={item.truncated ? "Output (truncated)" : "Output"}
      copyText={item.output}
      copyLabel="Copy output"
    >
      <pre className={`${styles.mono} ${styles.pre}`}>{item.output}</pre>
    </CodePanel>
  ) : null;
  const inputPanel = showInput ? (
    <CodePanel title="Input" copyText={item.input} copyLabel="Copy input">
      <ToolInput text={item.input} />
    </CodePanel>
  ) : null;

  return (
    <div className={styles.detailStack}>
      {showRawTitle && (
        <CodePanel
          title={
            <>
              {humanized.rawName
                ? `Raw tool: ${humanized.rawName}`
                : item.kind === "execute"
                  ? "Full command"
                  : "Call title"}
              {elapsed !== undefined ? ` · ${duration(elapsed)}` : ""}
            </>
          }
          copyText={item.title}
          copyLabel={item.kind === "execute" ? "Copy command" : "Copy title"}
        >
          <pre className={`${styles.mono} ${styles.pre}`}>{item.title}</pre>
        </CodePanel>
      )}

      {missingPaths.length > 0 && (
        <CodePanel
          title={missingPaths.length === 1 ? "Path" : "Paths"}
          copyText={missingPaths.join("\n")}
          copyLabel={missingPaths.length === 1 ? "Copy path" : "Copy paths"}
        >
          <pre className={`${styles.mono} ${styles.pre}`}>
            {missingPaths.join("\n")}
          </pre>
        </CodePanel>
      )}

      {diffSummary.hunks.map((diff, index) => (
        <TranscriptDiffBlock
          // biome-ignore lint/suspicious/noArrayIndexKey: positional immutable diffs
          key={`${diff.path}:${index}`}
          diff={diff}
        />
      ))}

      {outputPanel &&
        (hasStructuredDiff && item.kind === "edit" && !ownFailed ? (
          <Disclosure
            summaryClassName={`text-caption text-subtle ${styles.stepRow}`}
            bodyClassName={styles.nestedBox}
            summary={
              <>
                <Caret />
                <span>
                  {item.truncated ? "Raw output (truncated)" : "Raw output"}
                </span>
              </>
            }
          >
            {outputPanel}
          </Disclosure>
        ) : (
          outputPanel
        ))}

      {inputPanel &&
        (hasStructuredDiff ? (
          <Disclosure
            summaryClassName={`text-caption text-subtle ${styles.stepRow}`}
            bodyClassName={styles.nestedBox}
            summary={
              <>
                <Caret />
                <span>Raw input</span>
              </>
            }
          >
            {inputPanel}
          </Disclosure>
        ) : (
          inputPanel
        ))}

      {item.children && item.children.length > 0 && (
        <div className={styles.nestedBox}>
          <p className="text-caption text-subtle m-0">
            {item.childrenLabel ?? "Calls recorded during this script"}
          </p>
          {item.children.map((child) => renderChild(child))}
        </div>
      )}
    </div>
  );
}

/** Unified tool row for routine, edit, and failed tools so status transitions
 * (e.g. running -> failed) preserve the exact `<details>` element and open state. */
export const ToolRow = memo(function ToolRow({
  item,
  initialOpen,
  forceOpen,
  pinOnOpen,
  onToggle,
  renderChild,
}: {
  item: ToolItem;
  initialOpen: boolean;
  forceOpen: boolean;
  pinOnOpen: boolean;
  onToggle: (id: string, open: boolean, pinStandalone: boolean) => void;
  renderChild: (child: TranscriptItem) => ReactNode;
}) {
  const h = useMemo(() => humanizeTool(item), [item]);
  const ownFailed = isToolOwnFailure(item);
  const isEdit = item.kind === "edit";
  const failedKids = countFailedChildren(item);
  const statusLabel = STATUS_BADGE[item.status];
  const failure = useMemo(
    () => (ownFailed ? extractFailureSummary(item) : undefined),
    [ownFailed, item],
  );
  const diff = useMemo(
    () => (isEdit ? computeDiffSummary(item) : undefined),
    [isEdit, item],
  );
  const elapsed =
    item.completedAt !== undefined && item.completedAt > item.at
      ? item.completedAt - item.at
      : undefined;
  const Icon = ownFailed ? WarningCircleIcon : (ICONS[item.kind] ?? WrenchIcon);

  const handleOpenChange = useCallback(
    (open: boolean) => onToggle(item.id, open, pinOnOpen),
    [onToggle, item.id, pinOnOpen],
  );

  const cardClass = ownFailed
    ? styles.failureCard
    : isEdit
      ? styles.editCard
      : undefined;
  const summaryClass = ownFailed
    ? `text-body-sm ${styles.failureSummary}`
    : isEdit
      ? `text-body-sm ${styles.clusterHead}`
      : `text-body-sm ${styles.stepRow}`;
  const bodyClass = ownFailed || isEdit ? styles.clusterBody : styles.nestedBox;

  const headerLine = (
    <>
      <Caret />
      <Icon
        size={15}
        aria-hidden="true"
        className={
          ownFailed
            ? "text-danger"
            : isToolRunning(item)
              ? "text-accent"
              : "text-secondary"
        }
      />
      <span className={styles.stepText}>
        <span
          className={
            ownFailed
              ? "text-danger"
              : isEdit
                ? "text-secondary"
                : "text-primary"
          }
        >
          {h.verb}
        </span>
        {h.target && (
          <>
            {" "}
            <span
              className={
                item.kind === "execute"
                  ? `${styles.mono} ${ownFailed ? "text-danger" : "text-secondary"}`
                  : isEdit
                    ? "text-primary"
                    : "text-secondary"
              }
            >
              {h.target}
            </span>
          </>
        )}
        {failedKids > 0 && (
          <span className="text-danger">
            {" "}
            · {failedKids} failed {failedKids === 1 ? "call" : "calls"}
          </span>
        )}
      </span>
      {h.cwd && (
        <span className={`text-caption ${styles.cwdTag}`} title={h.cwd}>
          {h.cwd}
        </span>
      )}
      {item.permission && (
        <span
          className="text-caption text-secondary"
          title={`Permission options: ${item.permission.options.join(", ")}`}
        >
          <ShieldIcon size={13} aria-hidden="true" />{" "}
          {item.permission.outcome ?? "Permission requested"}
        </span>
      )}
      {diff && <DiffCounts added={diff.added} removed={diff.removed} />}
      {statusLabel &&
        !(item.status === "failed" && failure?.exitCode !== undefined) && (
          <Badge tone={ownFailed ? "danger" : "neutral"}>{statusLabel}</Badge>
        )}
      {failure?.exitCode !== undefined && (
        <span className={`text-caption ${styles.exitTag}`}>
          exit {failure.exitCode}
        </span>
      )}
      {(elapsed !== undefined || known(item.at)) && (
        <span className={`text-caption ${styles.stepMeta}`}>
          {elapsed !== undefined && <span>{duration(elapsed)}</span>}
          <Stamp at={item.at} />
        </span>
      )}
    </>
  );

  return (
    <Disclosure
      entryId={`item:${item.id}`}
      dataType="tool"
      dataStatus={item.status}
      className={cardClass}
      summaryClassName={summaryClass}
      bodyClassName={bodyClass}
      initialOpen={initialOpen}
      forceOpen={forceOpen}
      onOpenChange={handleOpenChange}
      summary={
        ownFailed ? (
          <>
            <span className={styles.failureTop}>{headerLine}</span>
            {failure?.excerpt && (
              <span className={`${styles.mono} ${styles.failureExcerptLine}`}>
                {failure.excerpt}
              </span>
            )}
          </>
        ) : (
          headerLine
        )
      }
    >
      <ToolDetailBody item={item} renderChild={renderChild} />
    </Disclosure>
  );
});
