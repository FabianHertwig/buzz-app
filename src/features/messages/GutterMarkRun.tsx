import type { ConversationExtensions } from "../conversation/contracts";
import {
  useGutterMarks,
  matchingGutterMark,
  GutterMarkBadge,
} from "../conversation/GutterMark";
import { SurfaceButton } from "../../shared/design-system/ui/SurfaceButton";
import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import type { ChannelMessage, Profile } from "../relay/contracts";
import type { RelaySession } from "../relay/session";
import { useChannelIdentityNames } from "../identity-names/react";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { PreviewCard } from "../../shared/design-system/ui/PreviewCard";
import { avatarMedia } from "../../shared/avatar-source";
import { formatTime } from "../../shared/datetime";
import { useMessageDensity } from "../../shared/theme/message-density";
import { threadTitleText } from "./thread-title-line";
import styles from "./GutterMarkRun.module.css";

/** Text boxes at the edge of a compact row, rather than its full-width block.
 * Only rows beside a gutter mark pay for a Range or a resize subscription. */
function textEdge(row: HTMLElement, last: boolean) {
  const boxes: DOMRect[] = [];
  const walker = document.createTreeWalker(
    row.querySelector("[data-message-action-anchor]") ?? row,
    NodeFilter.SHOW_TEXT,
  );
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.textContent?.trim()) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    if (typeof range.getClientRects === "function")
      boxes.push(
        ...Array.from(range.getClientRects()).filter(
          (box) => box.width > 0 && box.height > 0,
        ),
      );
  }
  if (!boxes.length) return;
  const edge = last
    ? Math.max(...boxes.map((box) => box.bottom))
    : Math.min(...boxes.map((box) => box.top));
  return {
    edge,
    right: Math.max(
      ...boxes
        .filter((box) => Math.abs((last ? box.bottom : box.top) - edge) < 3)
        .map((box) => box.right),
    ),
  };
}

type Gap = { before: number; after: number; left: number; right: number };
const emptyGap: Gap = { before: 0, after: 0, left: 0, right: 0 };
type PointerPosition = { clientX: number; clientY: number };
type OpenThread = (id: string, rootId: string) => void;

/** Up to two faces, one per author in first-appearance order. */
function gutterFaces(rows: readonly ChannelMessage[]) {
  const faces: ChannelMessage[] = [];
  for (const row of rows) {
    if (faces.length === 2) break;
    if (!faces.some((face) => face.authorId === row.authorId)) faces.push(row);
  }
  return faces;
}

/** The chip counts the threads no face stands for, so faces and chip add up
 * to the rows the hover card lists. */
const gutterOverflow = (
  rows: readonly ChannelMessage[],
  faces: readonly ChannelMessage[],
) => rows.length - faces.length;

export function GutterMarkRun({
  rows,
  session,
  profiles,
  agentPubkeys,
  viewer,
  expanded,
  onToggle,
  renderHistory,
  onOpenThread,
  previousId,
  nextId,
  onReveal,
  gutterMarks,
}: {
  /** Place the mark and report whether its virtual neighbors have measured. */
  onReveal?(target: HTMLElement): boolean;
  gutterMarks?: ConversationExtensions["gutterMarks"] | undefined;
  rows: readonly ChannelMessage[];
  session: RelaySession;
  profiles: ReadonlyMap<string, Profile>;
  agentPubkeys: ReadonlySet<string>;
  viewer?: string | undefined;
  expanded: boolean;
  onToggle(): void;
  /** `openTitle` is a tray row's title-line tap: the gutter mark's
   * destination, then the host thread. Other thread controls keep the host
   * thread. */
  renderHistory(row: ChannelMessage, openTitle: () => void): ReactNode;
  onOpenThread?: OpenThread | undefined;
  previousId?: string | undefined;
  nextId?: string | undefined;
}) {
  const contributions = useGutterMarks(gutterMarks);
  const density = useMessageDensity();
  const compact = density === "compact";
  const resolveName = useChannelIdentityNames(session, rows[0]?.channelId);
  const root = useRef<HTMLDivElement>(null);
  const [gap, setGap] = useState(emptyGap);
  const appliedGap = useRef(emptyGap);
  const refreshGap = useRef<() => boolean>(() => true);
  const [preview, setPreview] = useState<string>();
  const dismissedHover = useRef<AbortController | undefined>(undefined);
  const trayId = useId();
  const opener = useRef<HTMLButtonElement>(null);
  const focusAfterCollapse = useRef(false);
  const name = (row: ChannelMessage) =>
    resolveName(
      row.authorId,
      profiles.get(row.authorId)?.name ?? row.authorId.slice(0, 10),
    );
  const title = (row: ChannelMessage) => threadTitleText(row.content);
  /** The matching mark's destination first, then the host thread. */
  /** Whether the matching mark opened its own destination. */
  const openMark = (row: ChannelMessage) => {
    try {
      return (
        matchingGutterMark(
          gutterMarks?.snapshot() ?? contributions,
          row,
        )?.open?.(row) === true
      );
    } catch {
      /* A failed optional destination falls back to the host. */
      return false;
    }
  };
  const openRow = (row: ChannelMessage) => {
    if (!openMark(row)) onOpenThread?.(row.id, row.id);
  };
  const latest = useRef({ rows, openRow });
  useLayoutEffect(() => {
    latest.current = { rows, openRow };
  });
  // Memoized tray rows keep one title opener per thread across renders.
  const titleOpeners = useRef(new Map<string, () => void>());
  const titleOpener = (id: string) => {
    let opener = titleOpeners.current.get(id);
    if (!opener) {
      opener = () => {
        const row = latest.current.rows.find((entry) => entry.id === id);
        if (row) latest.current.openRow(row);
      };
      titleOpeners.current.set(id, opener);
    }
    return opener;
  };
  const avatar = (row: ChannelMessage, size: "fill" | "tiny") => (
    <Avatar
      alt=""
      fallback={name(row)}
      size={size}
      src={avatarMedia(profiles.get(row.authorId)?.picture, session.media)}
      shape={
        agentPubkeys.has(row.authorId) || profiles.get(row.authorId)?.isAgent
          ? "squircle"
          : "circle"
      }
    />
  );
  const groups = compact
    ? [{ side: "right" as const, rows }]
    : [
        {
          side: "left" as const,
          rows: rows.filter((row) => row.authorId !== viewer),
        },
        {
          side: "right" as const,
          rows: rows.filter((row) => row.authorId === viewer),
        },
      ].filter((group) => group.rows.length);
  const sides = groups.map((group) => group.side).join(",");
  useLayoutEffect(
    () => () => {
      dismissedHover.current?.abort();
      dismissedHover.current = undefined;
    },
    [],
  );

  useLayoutEffect(() => {
    const node = root.current;
    const list = node?.closest("ol");
    if (!node || !list) return;
    const find = (id: string | undefined) =>
      id
        ? [...list.querySelectorAll<HTMLElement>("[data-message-id]")].find(
            (row) => row.dataset.messageId === id,
          )
        : undefined;
    let before: HTMLElement | undefined, after: HTMLElement | undefined;
    let observer: ResizeObserver | undefined;
    let mutations: MutationObserver | undefined;
    const observeMutations = () => {
      if (!mutations) return;
      mutations.disconnect();
      mutations.observe(list, { childList: true, subtree: true });
      if (!compact) return;
      // A text edit can change the seam clearance without resizing the row.
      if (before)
        mutations.observe(before, { characterData: true, subtree: true });
      if (after)
        mutations.observe(after, { characterData: true, subtree: true });
    };
    const watch = (
      old: HTMLElement | undefined,
      next: HTMLElement | undefined,
    ) => {
      if (old !== next) {
        if (old) observer?.unobserve(old);
        if (next) observer?.observe(next);
      }
      return next;
    };
    const update = () => {
      if (expanded) return true;
      const previous = find(previousId);
      const next = find(nextId);
      if (previous !== before || next !== after) {
        before = watch(before, previous);
        after = watch(after, next);
        if (compact) observeMutations();
      }
      // Read committed padding: a second measurement can precede React's
      // commit of the result from the first one.
      const { top: y, height: total } = node.getBoundingClientRect();
      const result = { ...emptyGap };
      for (const side of sides.split(",") as ("left" | "right")[]) {
        const faceEdge = (row: HTMLElement | undefined, last: boolean) => {
          if (!row) return;
          if (compact) {
            const text = textEdge(row, last);
            const mark = node
              .querySelector<HTMLElement>(`[data-gutter-side="${side}"]`)
              ?.getBoundingClientRect();
            return text && mark && text.right > mark.left - 6
              ? text.edge - y - (last ? 0 : total)
              : undefined;
          }
          if (
            (row.querySelector("[data-viewer-message]") ? "right" : "left") !==
            side
          )
            return;
          const face = row
            .querySelector("[data-message-avatar]")
            ?.getBoundingClientRect();
          return face ? (last ? face.bottom : face.top - total) - y : undefined;
        };
        const p = faceEdge(before, true),
          n = faceEdge(after, false);
        const nearP = p !== undefined && -p < 14;
        const nearN = n !== undefined && n < 14;
        result.before = Math.max(result.before, nearP ? 6 : 0);
        result.after = Math.max(result.after, nearN ? 6 : 0);
        // With one occupied side of the seam, slide into its empty half.
        result[side] =
          nearP && !nearN
            ? Math.max(0, (p ?? 0) + 16 - result.before)
            : nearN && !nearP
              ? Math.min(0, (n ?? 0) - 16 + result.after)
              : 0;
      }
      const unchanged = Object.keys(result).every(
        (key) =>
          appliedGap.current[key as keyof Gap] === result[key as keyof Gap],
      );
      appliedGap.current = result;
      setGap((current) =>
        Object.keys(result).every(
          (key) => current[key as keyof Gap] === result[key as keyof Gap],
        )
          ? current
          : result,
      );
      return unchanged;
    };
    refreshGap.current = update;
    update();
    if (typeof ResizeObserver === "undefined") return;
    let frame: number | undefined;
    const schedule = () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = undefined;
        update();
      });
    };
    observer = new ResizeObserver(schedule);
    mutations = new MutationObserver(schedule);
    observeMutations();
    observer.observe(list);
    if (before) observer.observe(before);
    if (after) observer.observe(after);
    return () => {
      observer?.disconnect();
      mutations?.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [compact, sides, previousId, nextId, expanded]);
  useLayoutEffect(() => {
    if (expanded) {
      focusAfterCollapse.current = false;
      return;
    }
    if (!focusAfterCollapse.current) return;
    // New input ends the handoff even while the seam is still measuring.
    const document = root.current?.ownerDocument;
    const end = () => {
      focusAfterCollapse.current = false;
    };
    const focused = (event: FocusEvent) => {
      if (
        !(event.target instanceof Element) ||
        !event.target.matches("[data-gutter-side]")
      )
        end();
    };
    const events = ["pointerdown", "keydown", "wheel", "touchstart"] as const;
    for (const event of events)
      document?.addEventListener(event, end, { capture: true, passive: true });
    document?.addEventListener("focusin", focused);
    return () => {
      for (const event of events)
        document?.removeEventListener(event, end, true);
      document?.removeEventListener("focusin", focused);
    };
  }, [expanded]);
  useLayoutEffect(() => {
    if (expanded || !focusAfterCollapse.current) return;
    // Closing remeasures the seam after Virtua places the neighboring rows.
    // A later gap commit can move the mark again, so retain this handoff
    // through those renders rather than ending it at the first frame.
    let previous: string | undefined;
    let frame = 0;
    let observer: ResizeObserver | undefined;
    let channel: MessageChannel | undefined;
    let cancelled = false;
    const schedule = () => {
      if (typeof ResizeObserver === "undefined") {
        frame = requestAnimationFrame(restore);
        return;
      }
      // WebKit can run animation frames before pending resize deliveries.
      // A fresh observer's initial notification follows a real layout. Leave
      // its delivery loop before scrolling or observing the next update.
      observer = new ResizeObserver(() => {
        observer?.disconnect();
        if (cancelled) return;
        channel = new MessageChannel();
        channel.port1.onmessage = () => {
          channel?.port1.close();
          channel?.port2.close();
          channel = undefined;
          if (!cancelled) restore();
        };
        channel.port2.postMessage(null);
      });
      observer.observe(document.documentElement);
    };
    const restore = () => {
      if (!focusAfterCollapse.current) return;
      const target = opener.current?.isConnected
        ? opener.current
        : root.current?.querySelector<HTMLButtonElement>("[data-gutter-side]");
      target?.focus({ preventScroll: true });
      if (!target) return;
      const measured = onReveal?.(target) ?? true;
      // The observer's scheduled callback may still be pending even after
      // the virtual rows measure. Read the seam now before ending the handoff.
      const gapSettled = refreshGap.current();
      const bounds = target.getBoundingClientRect();
      const geometry = `${bounds.top}:${bounds.bottom}:${root.current?.getAttribute("style")}`;
      // Verify one rendering update after the measured placement. The gap
      // observer may commit its final slide after Virtua places its neighbor.
      if (measured && gapSettled && geometry === previous) {
        focusAfterCollapse.current = false;
        return;
      }
      previous = measured && gapSettled ? geometry : undefined;
      schedule();
    };
    schedule();
    return () => {
      cancelled = true;
      observer?.disconnect();
      channel?.port1.close();
      channel?.port2.close();
      cancelAnimationFrame(frame);
    };
  });
  const collapse = (clickedAt?: PointerPosition) => {
    if (root.current) {
      // Shrinking the tray can move the seam under a resting pointer.
      const clientX = clickedAt?.clientX;
      const clientY = clickedAt?.clientY;
      dismissedHover.current?.abort();
      const untilMove = new AbortController();
      dismissedHover.current = untilMove;
      root.current.ownerDocument.addEventListener(
        "pointermove",
        (pointer) => {
          if (pointer.clientX === clientX && pointer.clientY === clientY)
            return;
          untilMove.abort();
          dismissedHover.current = undefined;
        },
        { capture: true, passive: true, signal: untilMove.signal },
      );
    }
    focusAfterCollapse.current = true;
    setPreview(undefined);
    onToggle();
  };
  const first = rows[0];
  if (!first) return null;
  const updatesLabel = `${rows.length} ${rows.length === 1 ? "update" : "updates"}`;
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Handles Escape bubbling from tray controls without adding a focus target or landmark.
    <div
      ref={root}
      className={styles.run}
      data-gutter-run={first.id}
      data-gutter-next-message={nextId}
      data-expanded={expanded || undefined}
      style={
        {
          "--gutter-before": `${gap.before}px`,
          "--gutter-after": `${gap.after}px`,
        } as CSSProperties
      }
      onKeyDown={(event) => {
        if (
          event.key === "Escape" &&
          expanded &&
          !event.defaultPrevented &&
          event.currentTarget.contains(event.target as Node)
        ) {
          event.preventDefault();
          event.stopPropagation();
          collapse();
        }
      }}
    >
      {groups.map(({ side, rows: items }) => {
        const item = items[0];
        if (!item) return null;
        const contribution = matchingGutterMark(contributions, item);
        const faces = gutterFaces(items);
        // A single thread with a destination opens it instead of the tray.
        const opensMark = items.length === 1 && !!contribution?.open;
        const overflow = gutterOverflow(items, faces);
        return (
          <PreviewCard
            key={side}
            className={styles.preview}
            pointerActions
            aria-label={
              items.length === 1
                ? `Thread by ${name(item)}`
                : `${items.length} updates`
            }
            intent="gutter"
            side={side === "left" ? "right" : "left"}
            align="start"
            open={!expanded && preview === side}
            onOpenChange={(open, details) => {
              if (open && (expanded || dismissedHover.current)) {
                details.cancel();
                return;
              }
              setPreview(open ? side : undefined);
            }}
            trigger={
              <SurfaceButton
                type="button"
                data-buzz-ui=""
                data-gutter-side={side}
                data-preview-message-id={
                  expanded ? undefined : items.at(-1)?.id
                }
                className={styles.mark}
                style={{ "--gutter-slide": `${gap[side]}px` } as CSSProperties}
                aria-expanded={opensMark && !expanded ? undefined : expanded}
                aria-controls={expanded ? trayId : undefined}
                aria-label={
                  items.length === 1
                    ? `${name(item)} ${contribution?.title ?? "thread"}: ${title(item)}`
                    : `${items.length} updates`
                }
                onClick={(event) => {
                  opener.current = event.currentTarget;
                  if ((event.metaKey || event.ctrlKey) && items.length === 1) {
                    setPreview(undefined);
                    openRow(item);
                    return;
                  }
                  if (expanded) {
                    collapse(event.detail > 0 ? event : undefined);
                    return;
                  }
                  setPreview(undefined);
                  // A refused destination expands, like a plain thread.
                  if (opensMark && openMark(item)) return;
                  onToggle();
                }}
              >
                <span className={styles.faces} aria-hidden="true">
                  {faces.map((row) => (
                    <span key={row.id} className={styles.face}>
                      {avatar(row, "fill")}
                    </span>
                  ))}
                </span>
                {items.length === 1 && (
                  <span className={styles.badge} aria-hidden="true">
                    <GutterMarkBadge mark={contribution} />
                  </span>
                )}
                {overflow > 0 && (
                  <span className={styles.count} aria-hidden="true">
                    +{overflow}
                  </span>
                )}
              </SurfaceButton>
            }
          >
            {items.map((row) => {
              const mark = matchingGutterMark(contributions, row);
              return (
                <SurfaceButton
                  key={row.id}
                  type="button"
                  tabIndex={-1}
                  className={styles.previewRow}
                  aria-label={`${mark?.open ? mark.title : "Open thread"}: ${title(row)} by ${name(row)}`}
                  onClick={() => {
                    // Thread navigation remembers the opener for return focus.
                    root.current
                      ?.querySelector<HTMLButtonElement>(
                        `[data-gutter-side="${side}"]`,
                      )
                      ?.focus({ preventScroll: true });
                    setPreview(undefined);
                    openRow(row);
                  }}
                >
                  {avatar(row, "tiny")}
                  <span className={styles.previewBadge} aria-hidden="true">
                    <GutterMarkBadge mark={mark} />
                  </span>
                  <span className={styles.previewTitle}>{title(row)}</span>
                  <span className={styles.previewTime}>
                    {formatTime(row.createdAt)}
                  </span>
                </SurfaceButton>
              );
            })}
          </PreviewCard>
        );
      })}
      {expanded && (
        <section id={trayId} className={styles.tray} aria-label={updatesLabel}>
          {rows.map((row) => (
            <div key={row.id}>{renderHistory(row, titleOpener(row.id))}</div>
          ))}
        </section>
      )}
    </div>
  );
}
