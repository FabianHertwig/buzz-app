import {
  Component,
  Fragment,
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import { useClockFormat } from "../../shared/clock-preference";
import {
  ArrowsInIcon,
  ArrowsLeftRightIcon,
  BellIcon,
  BulbIcon,
  CheckCircleIcon,
  ClockIcon,
  DotsThreeIcon,
  FileCodeIcon,
  FileTextIcon,
  ListChecksIcon,
  PauseIcon,
  QuestionIcon,
  XCircleIcon,
} from "../../shared/design-system/icons/index";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { Badge } from "../../shared/design-system/ui/Badge";
import { ShimmerText } from "../../shared/design-system/ui/ShimmerText";
import { TypingDots } from "../../shared/design-system/ui/TypingDots";
import referenceStyles from "../../shared/InlineReference.module.css";
import {
  flushOverflowChecks,
  OverflowBatchContext,
} from "../markdown/code-blocks";
import { fitsDocumentRenderBudget } from "../markdown/document-profile";
import {
  MarkdownDocument,
  sharedComponents,
} from "../markdown/MarkdownDocument";
import type { MarkdownProfile } from "../markdown/profiles";
import { usePanelShown } from "../panels/pane-shown";
import { readerInputs } from "../profiles/target";
import { useAvatarPreview } from "../profiles/use-avatar-preview";
import type { ProfileQueries } from "../relay/profile-directory";
import { useProfileGeneration } from "../relay/react";
import {
  promptEventIds,
  sectionTitle,
  sentEventIds,
  type PromptSection,
  type ToolItem,
  type Transcript,
  type TranscriptItem,
  type TranscriptTurn,
} from "./activity-transcript";
import styles from "./ActivityTranscript.module.css";
import { bundledPoster } from "./avatar-packs";
import { AgentsContext } from "./react";
import type { AgentViewProps } from "./service";
import {
  describePromptOrigin,
  firstTurnReadInFull,
  holdsReply,
  formatTokens,
  humanizeTool,
  isToolRunning,
  previewText,
  quietAutomatedTurnPreview,
  resumedTurns,
  segmentTurn,
  summarizeEditedFiles,
  turnStatus,
  walkItems,
  type PromptOrigin,
  type TurnSegment,
  type TurnStatus,
} from "./transcript-presentation";
import {
  Caret,
  CodePanel,
  DiffCounts,
  Disclosure,
  duration,
  known,
  NoResultLabel,
  RepliesShown,
  Stamp,
  time,
} from "./transcript-primitives";
import { ToolRow } from "./TranscriptToolRow";

export { duration };

type TurnState = "working" | "unknown" | "ended";

const noSubscribe = () => () => {};
const none = () => undefined;

const PeopleContext = createContext<{
  profiles?: ProfileQueries | undefined;
  community?: string | undefined;
}>({});

const RowContext = createContext<{
  picture?: string | undefined;
  focused?: string | undefined;
}>({});

/** Whether a turn's posted replies and person's prompts start open. */
const ReadsInFull = createContext(false);

/** The Buzz events a profile was opened for, most wanted first, and the
 * reader's input count then. A transcript showing one of their turns shows it
 * first, once, and then reports `done`. */
export const TranscriptFocus = createContext<
  { events: readonly string[]; inputs: number; done(): void } | undefined
>(undefined);

/** The item, else the turn, that the first of `events` it has began or
 * posted, so a reply shows itself before the prompt it answered. */
function focusedEntry(transcript: Transcript, events: readonly string[]) {
  // Newest first: a retried request's latest attempt is the one that answered.
  const turns = [...transcript.turns].reverse();
  for (const event of events)
    for (const turn of turns) {
      const item = turn.items.find((entry) => shows(entry, event));
      if (item) return `item:${item.id}`;
      if (turn.triggeringEventIds.includes(event)) return `turn:${turn.turnId}`;
    }
  return undefined;
}

/** Whether `item` began or posted `event`: a prompt for it, the reply it
 * is, or a call whose result, or a call its script made, names it as sent. */
function shows(item: TranscriptItem, event: string): boolean {
  switch (item.type) {
    case "prompt":
      return promptEventIds(item.sections).includes(event);
    case "message":
      return item.messageId === event;
    case "tool":
      return (
        sentEventIds(item.output).includes(event) ||
        !!item.children?.some((child) => shows(child, event))
      );
    default:
      return false;
  }
}

/** The nearest ancestor that scrolls, which the host supplies. */
function scroller(element: HTMLElement | null) {
  for (let node = element?.parentElement; node; node = node.parentElement)
    if (/auto|scroll/.test(getComputedStyle(node).overflowY)) return node;
  return undefined;
}

/** How near the end still counts as reading the latest. */
const END_SLACK = 32;

/** Opens at the latest step and keeps it in view as the transcript grows,
 * unless the reader has scrolled up to read earlier turns. */
function useFollowLatest(content: unknown, replies: unknown, enabled: boolean) {
  const timeline = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const restoredTop = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    const view = enabled ? scroller(timeline.current) : undefined;
    if (!view) return;
    const read = () => {
      const top = view.scrollTop;
      if (restoredTop.current === top) return;
      restoredTop.current = undefined;
      following.current =
        view.scrollHeight - top - view.clientHeight <= END_SLACK;
    };
    view.addEventListener("scroll", read, { passive: true });
    return () => view.removeEventListener("scroll", read);
  }, [enabled]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: content and replies are the changes to follow.
  useLayoutEffect(() => {
    const view = enabled && following.current && scroller(timeline.current);
    if (view) view.scrollTop = view.scrollHeight;
  }, [content, replies, enabled]);
  return { timeline, following, restoredTop };
}

type HistoryAnchor = {
  view: HTMLElement;
  candidates: { row: HTMLElement; offset: number }[];
};

/** Keeps the reader's visible row anchored when earlier history prepends above
 * a partial preview, and when every reply opens or folds. */
class TranscriptTimeline extends Component<{
  scroll: ReturnType<typeof useFollowLatest>;
  partial: boolean;
  focused: boolean;
  replies: { open: boolean } | undefined;
  children: ReactNode;
}> {
  getSnapshotBeforeUpdate({
    partial,
    replies,
  }: {
    partial: boolean;
    replies: { open: boolean } | undefined;
  }) {
    const repliesChanged = replies !== this.props.replies;
    if (
      !repliesChanged &&
      (!partial || this.props.partial || this.props.focused)
    )
      return null;
    const { timeline, following } = this.props.scroll;
    const body = timeline.current;
    const view = scroller(body);
    if (!body || !view) return null;
    if (
      following.current &&
      view.scrollHeight - view.scrollTop - view.clientHeight <= END_SLACK
    )
      return null;
    following.current = false;
    const top = view.getBoundingClientRect().top + view.clientTop;
    const header = body
      .closest("[data-transcript]")
      ?.querySelector(":scope > [data-transcript-header]");
    const visibleTop = Math.max(
      top,
      header?.getBoundingClientRect().bottom ?? top,
    );
    const bottom = top + view.clientHeight;
    const visible = (rect: DOMRect) =>
      rect.bottom > visibleTop && rect.top < bottom;
    const turn = [
      ...body.querySelectorAll<HTMLElement>(":scope > article"),
    ].find((article) => visible(article.getBoundingClientRect()));
    if (!turn) return null;
    // A long reply that folds comes back to the top instead of leaving view.
    const least =
      repliesChanged && !this.props.replies?.open
        ? visibleTop - top
        : Number.NEGATIVE_INFINITY;
    const offset = (rect: DOMRect, folds: boolean) =>
      folds ? Math.max(rect.top - top, least) : rect.top - top;
    const candidates: HistoryAnchor["candidates"] = [];
    for (const row of turn.querySelectorAll<HTMLElement>("[data-entry]")) {
      const rect = row.getBoundingClientRect();
      if (rect.top >= bottom) break;
      if (visible(rect))
        candidates.push({
          row,
          offset: offset(rect, row.hasAttribute("data-reply")),
        });
    }
    candidates.push({
      row: turn,
      offset: offset(turn.getBoundingClientRect(), true),
    });
    return { view, candidates };
  }

  // Before anything here or in the parent reads the rows' heights.
  componentDidMount() {
    flushOverflowChecks();
  }

  componentDidUpdate(
    _previous: unknown,
    _state: unknown,
    anchor?: HistoryAnchor | null,
  ) {
    flushOverflowChecks();
    if (!anchor) return;
    const top = anchor.view.getBoundingClientRect().top + anchor.view.clientTop;
    const target = anchor.candidates.find(({ row }) => row.isConnected);
    if (!target) return;
    const { restoredTop } = this.props.scroll;
    anchor.view.scrollTop +=
      target.row.getBoundingClientRect().top - top - target.offset;
    restoredTop.current = anchor.view.scrollTop;
  }

  render() {
    return (
      <div
        ref={this.props.scroll.timeline}
        className={`text-body ${styles.timeline}`}
      >
        {this.props.children}
      </div>
    );
  }
}

/** Shows the focused entry once it is loaded, opening enclosing disclosures
 * imperatively so they stay open after focus clears, and moving focus only if
 * the reader has not interacted since opening. */
function useShowFocused(
  transcript: Transcript,
  timeline: { current: HTMLDivElement | null },
  following: { current: boolean },
  partial: boolean,
) {
  const focus = useContext(TranscriptFocus);
  const entry =
    !partial && focus ? focusedEntry(transcript, focus.events) : undefined;
  useLayoutEffect(() => {
    if (!focus || !entry) return;
    const element = [
      ...(timeline.current?.querySelectorAll<HTMLElement>("[data-entry]") ??
        []),
    ].find((node) => node.dataset.entry === entry);
    if (!element) return;

    for (
      let ancestor = element.parentElement;
      ancestor && ancestor !== timeline.current;
      ancestor = ancestor.parentElement
    ) {
      if (ancestor instanceof HTMLDetailsElement && !ancestor.open) {
        ancestor.open = true;
      }
    }

    const own = <E extends HTMLElement = HTMLElement>(selector: string) =>
      [...element.querySelectorAll<E>(selector)].find(
        (node) => node.closest("[data-entry]") === element,
      );
    const details = element instanceof HTMLDetailsElement ? element : undefined;
    if (details && !details.open) details.open = true;
    const ownSummary =
      details?.querySelector<HTMLElement>(":scope > summary") ?? undefined;

    const surface =
      own("[data-arrival-surface]") ??
      (element.hasAttribute("data-arrival-surface") ? element : undefined) ??
      ownSummary ??
      element;
    for (const marked of timeline.current?.querySelectorAll("[data-arrived]") ??
      [])
      marked.removeAttribute("data-arrived");
    void surface.offsetWidth;
    surface.setAttribute("data-arrived", "");
    const unmark = () => surface.removeAttribute("data-arrived");
    surface.addEventListener("animationend", unmark, { once: true });
    surface.addEventListener("animationcancel", unmark, { once: true });
    following.current = false;

    const header = element
      .closest("[data-transcript]")
      ?.querySelector<HTMLElement>(":scope > [data-transcript-header]");
    element.style.scrollMarginBlockStart = `calc(${header?.offsetHeight ?? 0}px + var(--space-2))`;
    element.scrollIntoView({ block: "start" });
    element.style.removeProperty("scroll-margin-block-start");

    requestAnimationFrame(() => {
      if (!element.isConnected || readerInputs() !== focus.inputs) return;
      const target = ownSummary ?? element;
      if (target === element) element.tabIndex = -1;
      target.focus({ preventScroll: true });
    });
    focus.done();
  }, [focus, entry, timeline, following]);
  return entry;
}

/** Single owner of a turn's reader-opened state and stable cluster keys. All
 * mutations happen in event callbacks or layout effects, never during render. */
function useTurnOpenState(turn: TranscriptTurn) {
  const openedItems = useRef(new Set<string>());
  const pinnedItems = useRef(new Set<string>());
  const openClusters = useRef(new Set<string>());
  const itemToCluster = useRef(new Map<string, string>());

  const onToggleItem = useCallback(
    (id: string, open: boolean, pinStandalone = false) => {
      if (open) {
        openedItems.current.add(id);
        if (pinStandalone) pinnedItems.current.add(id);
      } else {
        openedItems.current.delete(id);
      }
    },
    [],
  );

  const onToggleCluster = useCallback((id: string, open: boolean) => {
    if (open) openClusters.current.add(id);
    else openClusters.current.delete(id);
  }, []);

  const { headerPrompt, segments: rawSegments } = useMemo(
    () => segmentTurn(turn, pinnedItems.current),
    [turn],
  );

  const resolved = useMemo(() => {
    const nextItemMap = new Map<string, string>();
    const usedKeys = new Set<string>();
    const inheritedOpenIds: string[] = [];
    const segments = rawSegments.map((seg) => {
      if (seg.kind !== "work-group") return seg;
      let inherited: string | undefined;
      let prevClusterId: string | undefined;
      for (const item of seg.items) {
        const candidate = itemToCluster.current.get(item.id);
        if (candidate) {
          prevClusterId ??= candidate;
          if (!usedKeys.has(candidate)) {
            inherited = candidate;
            break;
          }
        }
      }
      const stableId = inherited ?? seg.id;
      usedKeys.add(stableId);
      const splitFromOpen =
        !inherited &&
        prevClusterId !== undefined &&
        openClusters.current.has(prevClusterId);
      if (splitFromOpen) inheritedOpenIds.push(stableId);
      for (const item of seg.items) nextItemMap.set(item.id, stableId);
      return {
        ...seg,
        id: stableId,
        startOpen:
          splitFromOpen ||
          openClusters.current.has(stableId) ||
          seg.items.some((i) => openedItems.current.has(i.id)),
      };
    });
    return { segments, nextItemMap, inheritedOpenIds };
  }, [rawSegments]);

  useLayoutEffect(() => {
    itemToCluster.current = resolved.nextItemMap;
    for (const id of resolved.inheritedOpenIds) openClusters.current.add(id);
  }, [resolved]);

  return {
    headerPrompt,
    segments: resolved.segments,
    openedItems,
    openClusters,
    onToggleItem,
    onToggleCluster,
  };
}

/** Turn-by-turn transcript of the loaded activity, oldest first, opened at
 * the latest. */
export function ActivityTranscript({
  transcript,
  agentName,
  state,
  before,
  follow = true,
  replies,
  openConversation,
  agentPicture,
  agentKey,
  community,
}: {
  transcript: Transcript & { partial?: true };
  agentName: string;
  state: (turnId: string) => TurnState | undefined;
  /** Content rendered inside the timeline above the first turn, such as a
   * partial-history notice. */
  before?: ReactNode;
  /** Keep the latest step scrolled into view while the reader is at the end. */
  follow?: boolean;
  /** The reader's last choice to show or fold every reply. */
  replies?: { open: boolean } | undefined;
  /** Opens a turn's Buzz conversation when viewing activity across channels. */
  openConversation?: AgentViewProps["openConversation"];
  agentPicture?: string | undefined;
  agentKey?: string;
  community?: string | undefined;
}) {
  const partial = transcript.partial === true;
  const scroll = useFollowLatest(transcript, replies, follow);
  const focused = useShowFocused(
    transcript,
    scroll.timeline,
    scroll.following,
    partial,
  );

  const agents = useContext(AgentsContext);
  const relay = useSyncExternalStore(
    agents?.subscribe ?? noSubscribe,
    () => (agentKey ? agents?.relay(agentKey) : undefined),
    none,
  );
  const connection = useSyncExternalStore(
    relay?.subscribe ?? noSubscribe,
    relay?.snapshot ?? none,
    none,
  );
  const profiles =
    connection?.status === "ready" ? connection.session.profiles : undefined;
  const poster = agentPicture ? bundledPoster(agentPicture) : undefined;
  const picture = useAvatarPreview(
    poster ? "" : (agentPicture ?? ""),
    community,
    "small",
  );
  const peopleContext = useMemo(
    () => ({ profiles, community }),
    [profiles, community],
  );
  const rowContext = useMemo(
    () => ({ picture: poster ?? picture, focused }),
    [poster, picture, focused],
  );

  const fullFrom = useMemo(
    () => firstTurnReadInFull(transcript.turns),
    [transcript.turns],
  );
  const { resumed, interrupted } = useMemo(
    () => resumedTurns(transcript.turns),
    [transcript.turns],
  );

  return (
    <PeopleContext.Provider value={peopleContext}>
      <RowContext.Provider value={rowContext}>
        <RepliesShown value={replies}>
          <OverflowBatchContext value={true}>
            <TranscriptTimeline
              scroll={scroll}
              partial={partial}
              focused={focused !== undefined}
              replies={replies}
            >
              {before}
              {!transcript.turns.length && (
                <p className="text-body text-secondary">
                  No turns captured for this scope yet.
                </p>
              )}
              {transcript.turns.map((turn, index) => (
                <Fragment key={turn.turnId}>
                  {(turn.newSession || turn.continued) && (
                    <p className={`text-caption ${styles.session}`}>
                      {turn.newSession
                        ? "New session"
                        : "Session continued; earlier turns not shown"}
                    </p>
                  )}
                  <MemoizedTurn
                    turn={turn}
                    newest={index >= fullFrom}
                    resumed={resumed.has(turn.turnId)}
                    interrupted={interrupted.has(turn.turnId)}
                    // Some harnesses date a turn's end while it still works.
                    latestWorking={
                      index === transcript.turns.length - 1 &&
                      state(turn.turnId) === "working"
                    }
                    state={
                      turn.endedAt ||
                      turn.outcome ||
                      interrupted.has(turn.turnId)
                        ? "ended"
                        : (state(turn.turnId) ?? "unknown")
                    }
                    agentName={agentName}
                    openConversation={openConversation}
                  />
                </Fragment>
              ))}
            </TranscriptTimeline>
          </OverflowBatchContext>
        </RepliesShown>
      </RowContext.Provider>
    </PeopleContext.Provider>
  );
}

function Turn({
  turn,
  newest,
  resumed,
  interrupted,
  latestWorking,
  state,
  agentName,
  openConversation,
}: {
  turn: TranscriptTurn;
  newest: boolean;
  /** Buzz gave it again after it stopped partway. */
  resumed: boolean;
  /** It stopped partway, and a later turn carries it on. */
  interrupted: boolean;
  /** The agent is working and no later turn is shown. */
  latestWorking: boolean;
  state: TurnState;
  agentName: string;
  openConversation?: AgentViewProps["openConversation"];
}) {
  useClockFormat();
  // Kept from the first render, so a turn never folds as newer ones arrive,
  // and a reply still opens when a turn that was working posts it.
  const [readsInFull] = useState(newest || state === "working");
  const { focused } = useContext(RowContext);
  const { channelId, threadRootId } = turn;
  const openPlace =
    openConversation && channelId && threadRootId !== undefined
      ? () => openConversation(channelId, threadRootId ?? undefined)
      : undefined;

  const { status, label } = useMemo(
    () => turnStatus(turn, state, interrupted),
    [turn, state, interrupted],
  );
  const noResult =
    latestWorking || state === "working"
      ? undefined
      : status === "interrupted"
        ? "Interrupted"
        : state === "ended"
          ? "No result"
          : undefined;
  const durationMs =
    turn.endedAt && turn.startedAt && turn.endedAt >= turn.startedAt
      ? turn.endedAt - turn.startedAt
      : undefined;
  const editedFiles = useMemo(
    () => summarizeEditedFiles(turn.items),
    [turn.items],
  );

  const {
    headerPrompt,
    segments,
    openedItems,
    openClusters,
    onToggleItem,
    onToggleCluster,
  } = useTurnOpenState(turn);

  const hasHeader =
    state !== "working" ||
    Boolean(headerPrompt) ||
    Boolean(openConversation) ||
    turn.config.length > 0 ||
    Boolean(turn.context);

  const quietPreview = useMemo(
    () => quietAutomatedTurnPreview(turn, headerPrompt, state, interrupted),
    [turn, headerPrompt, state, interrupted],
  );
  const quietContainsFocused = useMemo(() => {
    if (!quietPreview || !focused || focused === `turn:${turn.turnId}`)
      return false;
    let found = false;
    walkItems(turn.items, (item) => {
      if (`item:${item.id}` === focused) found = true;
    });
    return found;
  }, [quietPreview, focused, turn.turnId, turn.items]);

  const turnContent = (
    <>
      {hasHeader && (
        <header className={styles.turnHeader} data-status={status}>
          <div className={styles.turnTopRow}>
            <div className={styles.metaCluster}>
              {headerPrompt && <PromptOriginHeader item={headerPrompt} />}
              {resumed && <Badge tone="neutral">Resumed</Badge>}
              {state !== "working" && (
                <StatusIndicator
                  status={status}
                  label={label}
                  durationMs={durationMs}
                />
              )}
              {openConversation && (
                <span className="text-caption text-secondary">
                  {openPlace ? (
                    <button
                      type="button"
                      className={referenceStyles.link}
                      onClick={openPlace}
                    >
                      {turn.threadRootId
                        ? `Thread ${turn.threadRootId.slice(0, 8)}`
                        : "Channel"}
                    </button>
                  ) : (
                    "Conversation unknown"
                  )}
                </span>
              )}
            </div>
            <TurnMetaBadges turn={turn} />
          </div>

          {headerPrompt && (
            <PromptBody
              item={headerPrompt}
              initialOpen={openedItems.current.has(headerPrompt.id)}
              onToggle={onToggleItem}
            />
          )}
        </header>
      )}

      {turn.partial && (
        <p className="text-caption text-secondary m-0">
          The start of this turn isn't loaded.
        </p>
      )}

      {editedFiles.length > 0 && (
        <ul className={styles.fileStrip} aria-label="Edited files">
          {editedFiles.map((file) => (
            <li
              key={file.path}
              className={`text-caption ${styles.filePill}`}
              title={file.path}
            >
              <FileCodeIcon size={13} aria-hidden="true" />
              <span className={styles.filePillName}>{file.file}</span>
              <DiffCounts added={file.added} removed={file.removed} />
            </li>
          ))}
        </ul>
      )}

      {segments.length > 0 && (
        <div className={styles.rail}>
          {segments.map((segment) =>
            segment.kind === "work-group" ? (
              <WorkCluster
                key={segment.id}
                segment={segment}
                agentName={agentName}
                openedItems={openedItems}
                onToggleItem={onToggleItem}
                onToggleCluster={onToggleCluster}
              />
            ) : (
              <ItemView
                key={segment.id}
                item={segment.item}
                agentName={agentName}
                isFinalAnswer={segment.isFinalAnswer}
                initialOpen={openedItems.current.has(segment.item.id)}
                pinOnOpen={segment.item.type === "message"}
                onToggle={onToggleItem}
              />
            ),
          )}
        </div>
      )}

      {turn.error && (
        <p role="note" className={`text-body-sm ${styles.errorNote}`}>
          {turn.error}
        </p>
      )}

      {state === "working" && <LiveWorkingBar turn={turn} />}
    </>
  );

  const isQuiet = Boolean(quietPreview && headerPrompt);

  return (
    <article
      className={styles.turnShell}
      data-entry={`turn:${turn.turnId}`}
      aria-label={
        known(turn.startedAt) ? `Turn ${time(turn.startedAt)}` : "Turn"
      }
    >
      <Disclosure
        dataType="turn"
        className={isQuiet ? styles.quietTurn : styles.turn}
        summaryClassName={
          isQuiet
            ? `text-body-sm ${styles.quietTurnHead}`
            : styles.hiddenSummary
        }
        bodyClassName={isQuiet ? styles.quietTurnBody : styles.turnBody}
        collapsible={isQuiet}
        keepOpenOnCollapse={
          openedItems.current.size > 0 ||
          openClusters.current.size > 0 ||
          quietContainsFocused
        }
        forceOpen={quietContainsFocused}
        unmountOnClose
        summary={
          isQuiet && headerPrompt ? (
            <>
              <Caret />
              <PromptOriginHeader item={headerPrompt} />
              <span className={`text-secondary ${styles.stepText}`}>
                {quietPreview}
              </span>
              <span className={`text-caption ${styles.stepMeta}`}>
                {durationMs !== undefined && durationMs > 0 && (
                  <span>{duration(durationMs)}</span>
                )}
                <Stamp at={turn.endedAt ?? turn.startedAt} />
              </span>
            </>
          ) : null
        }
      >
        <ReadsInFull value={readsInFull}>
          <NoResultLabel value={noResult}>{turnContent}</NoResultLabel>
        </ReadsInFull>
      </Disclosure>
    </article>
  );
}

const MemoizedTurn = memo(Turn);

function StatusIndicator({
  status,
  label,
  durationMs,
}: {
  status: TurnStatus;
  label: string;
  durationMs?: number | undefined;
}) {
  const Icon =
    status === "completed"
      ? CheckCircleIcon
      : status === "failed"
        ? XCircleIcon
        : status === "interrupted"
          ? PauseIcon
          : QuestionIcon;
  // Completed is the expected outcome, so it shows as a quiet check and the
  // duration; its name stays available to assistive technology.
  const quiet = status === "completed";
  return (
    <span className={`text-caption ${styles.statusDot}`} data-status={status}>
      <Icon size={14} aria-hidden="true" />
      <span className={quiet ? "sr-only" : undefined}>{label}</span>
      {durationMs !== undefined && durationMs > 0 && (
        <span>
          {quiet ? "" : "· "}
          {duration(durationMs)}
        </span>
      )}
    </span>
  );
}

function TurnMetaBadges({ turn }: { turn: TranscriptTurn }) {
  return (
    <span className={`text-caption ${styles.metaCluster}`}>
      {turn.config.map((value) => (
        <span key={value} className={styles.metaDetail}>
          {value}
        </span>
      ))}
      {turn.context && turn.context.size > 0 && (
        <span className={styles.metaDetail}>
          {`${formatTokens(turn.context.used)} / ${formatTokens(turn.context.size)}`}
        </span>
      )}
      {turn.endedAt !== undefined && <Stamp at={turn.endedAt} />}
    </span>
  );
}

function LiveWorkingBar({ turn }: { turn: TranscriptTurn }) {
  const shown = usePanelShown();
  const [, tick] = useState(0);
  useEffect(() => {
    if (!shown) return;
    const id = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [shown]);

  const activeTool = [...turn.items]
    .reverse()
    .find((i): i is ToolItem => i.type === "tool" && isToolRunning(i));
  const detail = activeTool
    ? (() => {
        const h = humanizeTool(activeTool);
        return h.target ? `${h.verb} ${h.target}` : h.verb;
      })()
    : undefined;
  const elapsed =
    known(turn.startedAt) && Date.now() > turn.startedAt
      ? Date.now() - turn.startedAt
      : undefined;

  return (
    <div className={`text-body-sm ${styles.liveBar}`}>
      <span role="status" className={styles.liveLabel}>
        <TypingDots size="small" />
        <ShimmerText active>Working</ShimmerText>
      </span>
      {detail && <span className={styles.liveDetail}>{detail}</span>}
      {elapsed !== undefined && elapsed > 1000 && (
        <span className={`text-caption ${styles.stepMeta}`}>
          {duration(elapsed)}
        </span>
      )}
    </div>
  );
}

function PersonAvatar({
  name,
  pubkey,
}: {
  name: string;
  pubkey?: string | undefined;
}) {
  const { profiles, community } = useContext(PeopleContext);
  const key = pubkey && /^[0-9a-f]{64}$/.test(pubkey) ? pubkey : undefined;
  const generation = useProfileGeneration(profiles);
  useEffect(() => {
    void generation;
    if (key) void profiles?.ensure([key], "background").catch(() => {});
  }, [profiles, key, generation]);
  const profile = useSyncExternalStore(
    profiles?.subscribe ?? noSubscribe,
    () => (key ? profiles?.snapshot().get(key) : undefined),
    none,
  );
  const picture = useAvatarPreview(profile?.picture ?? "", community, "small");
  return (
    <span className={styles.avatarBox}>
      <Avatar src={picture} alt="" fallback={name} size="fill" />
    </span>
  );
}

function PromptOriginHeader({
  item,
}: {
  item: Extract<TranscriptItem, { type: "prompt" }>;
}) {
  const origin: PromptOrigin = useMemo(
    () => describePromptOrigin(item),
    [item],
  );
  if (origin.kind === "person" || origin.kind === "request") {
    return (
      <>
        <PersonAvatar name={origin.label} pubkey={item.authorPubkey} />
        <span className="text-label-sm text-primary">{origin.label}</span>
      </>
    );
  }
  const Icon =
    origin.kind === "timer"
      ? ClockIcon
      : origin.kind === "handoff"
        ? ArrowsLeftRightIcon
        : origin.kind === "compaction"
          ? ArrowsInIcon
          : BellIcon;
  return (
    <span className={styles.originBadge}>
      <Icon size={14} aria-hidden="true" />
      <Badge tone="neutral">{origin.label}</Badge>
    </span>
  );
}

function PromptBody({
  item,
  initialOpen = false,
  onToggle,
}: {
  item: Extract<TranscriptItem, { type: "prompt" }>;
  initialOpen?: boolean;
  onToggle: (id: string, open: boolean, pinStandalone?: boolean) => void;
}) {
  const { focused } = useContext(RowContext);
  const readsInFull = useContext(ReadsInFull);
  const isFocused = focused === `item:${item.id}`;
  const origin = useMemo(() => describePromptOrigin(item), [item]);
  const handleOpenChange = useCallback(
    (open: boolean) => onToggle(item.id, open),
    [onToggle, item.id],
  );
  return (
    <Disclosure
      entryId={`item:${item.id}`}
      dataType="prompt"
      summaryClassName={`text-body-sm ${styles.stepRow}`}
      bodyClassName={styles.nestedBox}
      // A person's recent ask reads in full; automated prompts stay folded.
      initialOpen={initialOpen || (readsInFull && origin.kind === "person")}
      isReply={origin.kind === "person"}
      forceOpen={isFocused}
      onOpenChange={handleOpenChange}
      summary={(open) => (
        <>
          <Caret />
          <span className={`text-secondary ${styles.stepText}`}>
            {open
              ? origin.kind === "person"
                ? "Prompt"
                : origin.label
              : origin.preview}
          </span>
        </>
      )}
    >
      <div className={styles.detailStack}>
        <div className="text-message" data-arrival-surface>
          <PromptText text={item.text} />
        </div>
        {item.sections.length > 1 && (
          <Sections title="Prompt context" sections={item.sections} />
        )}
      </div>
    </Disclosure>
  );
}

function Sections({
  title,
  sections,
  entryId,
}: {
  title: string;
  sections: readonly PromptSection[];
  entryId?: string | undefined;
}) {
  return (
    <Disclosure
      entryId={entryId}
      summaryClassName={`text-caption text-subtle ${styles.stepRow}`}
      bodyClassName={styles.nestedBox}
      summary={
        <>
          <Caret />
          <FileTextIcon size={14} aria-hidden="true" />
          <span>
            {title} · {sections.length} sections
          </span>
        </>
      }
    >
      {sections.map((section, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: sections are positional, immutable prompt parses.
        <CodePanel key={index} title={sectionTitle(section.tag)}>
          <pre className={`${styles.mono} ${styles.pre}`}>{section.body}</pre>
        </CodePanel>
      ))}
    </Disclosure>
  );
}

const WorkCluster = memo(function WorkCluster({
  segment,
  agentName,
  openedItems,
  onToggleItem,
  onToggleCluster,
}: {
  segment: Extract<TurnSegment, { kind: "work-group" }> & {
    startOpen: boolean;
  };
  agentName: string;
  openedItems: { current: Set<string> };
  onToggleItem: (id: string, open: boolean, pinStandalone?: boolean) => void;
  onToggleCluster: (id: string, open: boolean) => void;
}) {
  const { focused } = useContext(RowContext);
  const containsFocused =
    focused !== undefined &&
    segment.items.some((i) => `item:${i.id}` === focused);
  const isSingletonFlat = !segment.clustered && segment.items.length === 1;
  const handleClusterToggle = useCallback(
    (open: boolean) => onToggleCluster(segment.id, open),
    [onToggleCluster, segment.id],
  );

  return (
    <Disclosure
      dataType="cluster"
      className={segment.clustered ? styles.cluster : styles.flatRun}
      summaryClassName={
        segment.clustered
          ? `text-body-sm ${styles.clusterHead}`
          : styles.hiddenSummary
      }
      bodyClassName={
        segment.clustered ? styles.clusterBody : styles.flatRunBody
      }
      collapsible={segment.clustered}
      keepOpenOnCollapse={segment.startOpen || containsFocused}
      initialOpen={segment.startOpen}
      forceOpen={containsFocused}
      unmountOnClose
      onOpenChange={handleClusterToggle}
      summary={
        segment.clustered ? (
          <>
            <Caret />
            <span className={`text-primary ${styles.clusterText}`}>
              {segment.summary}
            </span>
            {segment.hasFailure && <Badge tone="danger">Failed</Badge>}
            {segment.durationMs !== undefined && segment.durationMs > 0 && (
              <span className={`text-caption ${styles.stepMeta}`}>
                {duration(segment.durationMs)}
              </span>
            )}
          </>
        ) : null
      }
    >
      {segment.items.map((item) => (
        <ItemView
          key={item.id}
          item={item}
          agentName={agentName}
          isFinalAnswer={false}
          initialOpen={openedItems.current.has(item.id)}
          pinOnOpen={item.type === "tool" && isSingletonFlat}
          onToggle={onToggleItem}
        />
      ))}
    </Disclosure>
  );
});

function ItemViewInner({
  item,
  agentName,
  isFinalAnswer = true,
  initialOpen = false,
  pinOnOpen = false,
  onToggle,
}: {
  item: TranscriptItem;
  agentName: string;
  isFinalAnswer?: boolean | undefined;
  initialOpen?: boolean;
  pinOnOpen?: boolean;
  onToggle: (id: string, open: boolean, pinStandalone?: boolean) => void;
}) {
  const { picture: avatarSource, focused } = useContext(RowContext);
  const readsInFull = useContext(ReadsInFull);
  const isFocused = focused === `item:${item.id}`;
  const isReply = holdsReply(item);
  // A recent reply posted to Buzz is what a reader came for, so it opens,
  // including when the post is confirmed after the row first shows.
  const opensReply = isFocused || (readsInFull && isReply);
  const handleOpenChange = useCallback(
    (open: boolean) => onToggle(item.id, open, pinOnOpen),
    [onToggle, item.id, pinOnOpen],
  );
  const renderChild = useCallback(
    (child: TranscriptItem) => (
      <ItemView
        key={child.id}
        item={child}
        agentName={agentName}
        isFinalAnswer={child.type === "message" && child.posted !== false}
        onToggle={onToggle}
      />
    ),
    [agentName, onToggle],
  );

  switch (item.type) {
    case "system":
      return (
        <Sections
          title="System prompt"
          sections={item.sections}
          entryId={`item:${item.id}`}
        />
      );

    case "prompt":
      return (
        <div className={styles.promptCard} data-type="prompt">
          <div className={styles.cardHead}>
            <PromptOriginHeader item={item} />
            {item.steer && <Badge tone="warning">Steer</Badge>}
          </div>
          <PromptBody
            item={item}
            initialOpen={initialOpen}
            onToggle={onToggle}
          />
        </div>
      );

    case "thought": {
      const preview = previewText(item.text, 120) || "Thinking";
      return (
        <Disclosure
          entryId={`item:${item.id}`}
          dataType="thought"
          summaryClassName={`text-body-sm ${styles.stepRow}`}
          bodyClassName={styles.nestedBox}
          initialOpen={initialOpen}
          forceOpen={isFocused}
          onOpenChange={handleOpenChange}
          summary={(open) => (
            <>
              <Caret />
              <BulbIcon size={15} aria-label="Thought" />
              <span className={`text-secondary ${styles.stepText}`}>
                {open ? "Thought" : preview}
              </span>
              {known(item.at) && (
                <span className={`text-caption ${styles.stepMeta}`}>
                  <Stamp at={item.at} />
                </span>
              )}
            </>
          )}
        >
          <Reply text={item.text} />
        </Disclosure>
      );
    }

    case "tool":
      return (
        <ToolRow
          item={item}
          initialOpen={initialOpen}
          forceOpen={opensReply}
          isReply={isReply}
          pinOnOpen={pinOnOpen}
          onToggle={onToggle}
          renderChild={renderChild}
        />
      );

    case "plan": {
      const done = item.entries.filter((e) => e.status === "completed").length;
      return (
        <Disclosure
          entryId={`item:${item.id}`}
          dataType="plan"
          className={styles.cluster}
          summaryClassName={`text-body-sm ${styles.clusterHead}`}
          bodyClassName={styles.clusterBody}
          initialOpen={initialOpen}
          forceOpen={isFocused}
          onOpenChange={handleOpenChange}
          summary={
            <>
              <Caret />
              <ListChecksIcon size={15} aria-hidden="true" />
              <span className="text-primary">Plan</span>
              <span className="text-caption text-subtle">
                {done}/{item.entries.length} completed
              </span>
            </>
          }
        >
          <ul className={`text-body-sm ${styles.planList}`} aria-label="Plan">
            {item.entries.map((entry, idx) => (
              <li
                // biome-ignore lint/suspicious/noArrayIndexKey: positional plan entries
                key={idx}
                className={styles.planRow}
                data-status={entry.status}
              >
                <span
                  className={
                    entry.status === "completed"
                      ? "text-success"
                      : "text-subtle"
                  }
                >
                  {entry.status === "completed" ? "✓" : "○"}
                </span>
                <span>{entry.content}</span>
              </li>
            ))}
          </ul>
        </Disclosure>
      );
    }

    case "message": {
      const preview = previewText(item.text, 160);
      if (!isFinalAnswer) {
        return (
          <Disclosure
            entryId={`item:${item.id}`}
            dataType="message"
            summaryClassName={`text-body-sm ${styles.stepRow}`}
            bodyClassName={styles.nestedBox}
            initialOpen={initialOpen}
            forceOpen={isFocused}
            onOpenChange={handleOpenChange}
            summary={(open) => (
              <>
                <Caret />
                <span className={`text-secondary ${styles.stepText}`}>
                  {open ? "Note" : preview || agentName}
                </span>
                {known(item.at) && (
                  <span className={`text-caption ${styles.stepMeta}`}>
                    <Stamp at={item.at} />
                  </span>
                )}
              </>
            )}
          >
            <div className="text-body-sm" data-arrival-surface>
              <Reply text={item.text} />
            </div>
          </Disclosure>
        );
      }
      return (
        <Disclosure
          entryId={`item:${item.id}`}
          dataType="message"
          className={styles.answerCard}
          summaryClassName={styles.answerSummary}
          bodyClassName={styles.answerBody}
          initialOpen={initialOpen}
          forceOpen={opensReply}
          isReply={isReply}
          onOpenChange={handleOpenChange}
          summary={(open) => (
            <>
              <span className={styles.cardHead}>
                <Caret />
                <span className={styles.avatarBox}>
                  <Avatar
                    src={avatarSource}
                    alt=""
                    fallback={agentName}
                    size="fill"
                    shape="squircle"
                  />
                </span>
                <span className="text-label-sm text-primary">{agentName}</span>
                {item.posted && (
                  <span className="text-caption text-subtle">Posted</span>
                )}
                <Stamp
                  at={item.at}
                  className={`text-caption text-subtle ${styles.cardTime}`}
                />
              </span>
              {!open && preview && (
                <span className={`text-body-sm ${styles.answerPreview}`}>
                  {preview}
                </span>
              )}
            </>
          )}
        >
          <div className="text-message" data-arrival-surface>
            <Reply text={item.text} />
          </div>
        </Disclosure>
      );
    }

    case "status":
      return (
        <div
          className={`text-caption text-subtle ${styles.stepRow}`}
          data-type="status"
          data-entry={`item:${item.id}`}
        >
          <DotsThreeIcon size={14} aria-hidden="true" />
          <span>{item.text}</span>
        </div>
      );
  }
}

const ItemView = memo(ItemViewInner);

const transcriptMarkdownProfile: MarkdownProfile = {
  syntax: [remarkGfm],
  transforms: [],
  html: "literal",
};

const promptMarkdownProfile: MarkdownProfile = {
  syntax: [remarkGfm],
  transforms: [remarkBreaks],
  html: "literal",
};

const MARKDOWN_CAPABILITIES = { copy: true };

const Reply = memo(function Reply({ text }: { text: string }) {
  if (!fitsDocumentRenderBudget(text, transcriptMarkdownProfile)) {
    return <p className={styles.plain}>{text}</p>;
  }
  return (
    <MarkdownDocument
      content={text}
      scale="message"
      profile={transcriptMarkdownProfile}
      components={sharedComponents}
      capabilities={MARKDOWN_CAPABILITIES}
      className={styles.markdown}
    />
  );
});

/** Renders prompt text verbatim: keeps literal XML framing lines as plain text
 * (Markdown treats leading `<tag>` blocks as raw HTML) and preserves single line breaks. */
const PromptText = memo(function PromptText({ text }: { text: string }) {
  if (
    !fitsDocumentRenderBudget(text, promptMarkdownProfile) ||
    /^\s*<[a-z][\w-]*[\s>]/i.test(text)
  ) {
    return <p className={styles.plain}>{text}</p>;
  }
  return (
    <MarkdownDocument
      content={text}
      scale="message"
      profile={promptMarkdownProfile}
      components={sharedComponents}
      capabilities={MARKDOWN_CAPABILITIES}
      className={styles.markdown}
    />
  );
});
