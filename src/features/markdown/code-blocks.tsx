import {
  Children,
  cloneElement,
  createContext,
  isValidElement,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type ReactNode,
} from "react";
import type { ExtraProps } from "react-markdown";
import { labelText } from "../messages/label-text";
import { CheckIcon, CopyIcon } from "../../shared/design-system/icons/index";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import { writeClipboardText } from "../../shared/clipboard";
import { useCopyFeedback } from "../../shared/CopyFeedback";
import { resolveMatch } from "../../plugins/contributions";
import type {
  CodeBlockRenderer,
  ContributionReader,
} from "../conversation/contracts";
import {
  ContributionBoundary,
  contributionKey,
} from "../conversation/ContributionBoundary";
import styles from "./Markdown.module.css";

/** The frame and action classes a host gives its code blocks; messages pass
 * their own, which compose these. */
export type CodeClasses = Readonly<{
  frame: string | undefined;
  actions: string | undefined;
}>;
const defaultClasses: CodeClasses = {
  frame: styles.codeFrame,
  actions: styles.codeActions,
};

/** True inside containers (`ThreadPanel`, `MarkdownDocument`) whose
 * `useLayoutEffect` synchronously flushes queued table overflow checks on the
 * same commit. Virtualized lists (`ChannelTimeline`) mount rows inside child
 * renders without re-rendering the parent, so they keep synchronous table
 * measurement to guarantee WebKit first-layout scrollbar containment. */
export const OverflowBatchContext = createContext(false);

const pendingTables = new Set<HTMLTableElement>();
const pendingCodes = new Set<HTMLElement>();
let overflowFlushScheduled = false;

/** Flush any queued table/code overflow measurements in a single read-then-write
 * pass. Message containers call this in `useLayoutEffect` so initial table
 * overflow attributes land synchronously before `MutationObserver`/Virtua
 * first-layout checks while still paying one layout pass across all mounted
 * tables and code blocks. */
export function flushOverflowChecks() {
  overflowFlushScheduled = false;
  if (!pendingTables.size && !pendingCodes.size) return;
  // Phase 1: read all layout geometry before mutating any element so a batch
  // of mounted tables/code blocks pays one layout pass instead of O(N) thrashes.
  const tableUpdates: [HTMLTableElement, string][] = [];
  for (const table of pendingTables) {
    if (!table.isConnected) continue;
    tableUpdates.push([table, String(table.scrollWidth > table.clientWidth)]);
  }
  pendingTables.clear();

  const codeUpdates: [HTMLElement, number][] = [];
  for (const code of pendingCodes) {
    if (!code.isConnected) continue;
    codeUpdates.push([code, code.scrollHeight > code.clientHeight ? 0 : -1]);
  }
  pendingCodes.clear();

  // Phase 2: apply only changed attributes/properties.
  for (const [table, overflow] of tableUpdates)
    if (table.dataset.overflow !== overflow) table.dataset.overflow = overflow;
  for (const [code, tabIndex] of codeUpdates)
    if (code.tabIndex !== tabIndex) code.tabIndex = tabIndex;
}

function scheduleOverflowFlush() {
  if (overflowFlushScheduled) return;
  overflowFlushScheduled = true;
  queueMicrotask(flushOverflowChecks);
}

function attachTableOverflow(table: HTMLTableElement | null, batched: boolean) {
  if (!table || typeof ResizeObserver === "undefined") return;
  const update = () => {
    const overflow = String(table.scrollWidth > table.clientWidth);
    if (table.dataset.overflow !== overflow) table.dataset.overflow = overflow;
  };
  if (batched) {
    pendingTables.add(table);
    scheduleOverflowFlush();
  } else {
    update();
  }
  const observer = new ResizeObserver(update);
  observer.observe(table);
  const contentObserver = new MutationObserver(
    batched
      ? () => {
          pendingTables.add(table);
          scheduleOverflowFlush();
        }
      : update,
  );
  contentObserver.observe(table, {
    childList: true,
    characterData: true,
    subtree: true,
  });
  return () => {
    pendingTables.delete(table);
    observer.disconnect();
    contentObserver.disconnect();
  };
}

/** WebKit adds an `overflow-x: auto` scrollbar after flex and grid ancestors
 * have taken their heights, then lays out only the table again. A scrollbar
 * that takes space then overlaps the next row, or leaves a gap when removed.
 * CSS chooses the scrollbar from measured overflow so it is laid out with
 * the ancestors. Observe content too: edits can change scrollWidth without
 * resizing a table at its width cap. Measure on mount because the resize
 * observer's first report arrives after the row's. */
export function observeTableOverflow(table: HTMLTableElement | null) {
  return attachTableOverflow(table, false);
}

/** Batched variant of `observeTableOverflow` for containers that call
 * `flushOverflowChecks()` synchronously in `useLayoutEffect` on every commit. */
export function observeTableOverflowBatched(table: HTMLTableElement | null) {
  return attachTableOverflow(table, true);
}

/** Only overflowing code needs a Tab stop. Recheck both layout and content:
 * a capped block can change its scroll height without changing its box. */
function observeCodeOverflow(code: HTMLElement | null) {
  if (!code) return;
  const update = () => {
    const next = code.scrollHeight > code.clientHeight ? 0 : -1;
    if (code.tabIndex !== next) code.tabIndex = next;
  };
  pendingCodes.add(code);
  scheduleOverflowFlush();
  if (typeof ResizeObserver === "undefined") return;
  const observer = new ResizeObserver(update);
  observer.observe(code);
  const contentObserver = new MutationObserver(() => {
    pendingCodes.add(code);
    scheduleOverflowFlush();
  });
  contentObserver.observe(code, {
    childList: true,
    characterData: true,
    subtree: true,
  });
  return () => {
    pendingCodes.delete(code);
    observer.disconnect();
    contentObserver.disconnect();
  };
}

/** The fence's info-string language, as remark records it on the inner `code`. */
export function codeLanguage(pre: ExtraProps["node"]) {
  const code = pre?.children[0];
  if (code?.type !== "element" || code.tagName !== "code") return undefined;
  const classes = code.properties.className;
  return Array.isArray(classes)
    ? classes
        .map(String)
        .find((name) => name.startsWith("language-"))
        ?.slice("language-".length)
    : undefined;
}

/** A fenced block's `pre`: the plain code with an optional copy action, or,
 * when a registry is given and the fence names a language, a plugin's
 * presentation with the plain code as its fallback. */
export function CodeFence({
  node,
  children,
  copy,
  focusable = true,
  registry,
  classes = defaultClasses,
  ...props
}: ComponentProps<"pre"> &
  ExtraProps & {
    copy: boolean | undefined;
    focusable?: boolean | undefined;
    registry: ContributionReader<CodeBlockRenderer> | undefined;
    classes?: CodeClasses | undefined;
  }) {
  const code = labelText(children).replace(/\n$/, "");
  const plain = (
    <pre {...props}>
      {Children.map(children, (child) =>
        focusable &&
        isValidElement<ComponentProps<"code">>(child) &&
        child.type === "code"
          ? cloneElement(child, { tabIndex: -1, ref: observeCodeOverflow })
          : child,
      )}
      {copy && <CodeActions code={code} className={classes.actions} />}
    </pre>
  );
  const language = codeLanguage(node);
  return language && registry ? (
    <CodeBlock
      registry={registry}
      language={language}
      code={code}
      fallback={plain}
      classes={classes}
    />
  ) : (
    plain
  );
}

/** A plugin presents the block and may add an action; the host keeps the frame,
 * action placement and copy, and restores the plain code when the plugin fails
 * or is removed. */
export function CodeBlock({
  registry,
  language,
  code,
  fallback,
  classes = defaultClasses,
}: {
  registry: ContributionReader<CodeBlockRenderer>;
  language: string;
  code: string;
  fallback: ReactNode;
  classes?: CodeClasses | undefined;
}) {
  const renderers = useSyncExternalStore(
    registry.subscribe,
    registry.snapshot,
    registry.snapshot,
  );
  const renderer = resolveMatch(renderers, language);
  if (!renderer) return fallback;
  const { component: Renderer, action: Action } = renderer;
  return (
    <ContributionBoundary
      key={`${contributionKey(renderer)}:${language}:${code}`}
      fallback={fallback}
    >
      {/* Selection copy reads the source here (selection-copy.ts). */}
      <div
        className={classes.frame}
        data-copy-code={code}
        data-copy-language={language}
      >
        <Renderer code={code} language={language} />
        <CodeActions code={code} className={classes.actions}>
          {Action && <Action code={code} language={language} />}
        </CodeActions>
      </div>
    </ContributionBoundary>
  );
}

export function CodeActions({
  code,
  children,
  className = defaultClasses.actions,
}: {
  code: string;
  children?: ReactNode;
  className?: string | undefined;
}) {
  const notify = useToastNotification();
  const { copied, copy, status } = useCopyFeedback();
  const [copying, setCopying] = useState(false);
  return (
    <span className={className}>
      {children}
      <IconButton
        hint="familiar"
        aria-label="Copy code block"
        title="Copy code block"
        disabled={copying}
        focusableWhenDisabled
        icon={copied ? <CheckIcon /> : <CopyIcon />}
        onClick={() => {
          setCopying(true);
          void copy(() => writeClipboardText(code)).then((result) => {
            if (result === "failed") notify("Failed to copy code", "error");
            setCopying(false);
          });
        }}
      />
      {status}
    </span>
  );
}
