import { Avatar } from "../../shared/design-system/ui/Avatar";
import { SidebarList } from "../../features/channel-navigation/SidebarList";
import { Button } from "../../shared/design-system/ui/Button";
import {
  ArrowDownIcon,
  ArrowUpIcon,
} from "../../shared/design-system/icons/index";
import {
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { CONVERSATION_LIST_LABEL, NEEDS_YOU } from "./conversation-rows";
import { sidebarScrollAnchor } from "./sidebar-scroll-anchor";
import { SidebarSubnavHost } from "./SidebarSectionSubnav";
import styles from "./Channels.module.css";
import { dmIdentity } from "../../features/identity-names/participant-order";
import { avatarMedia } from "../../shared/avatar-source";
import type { ChannelSummary, Profile } from "../../features/relay/contracts";

export type UnreadDmPreview = {
  name: string;
  src?: string | undefined;
  isAgent?: boolean | undefined;
};

type PreviewProfile = Pick<Profile, "name" | "picture" | "isAgent">;

/** The face unread cues show for each DM its row shows a face for, matching
 * the row you're looking for. Other conversations still count, without one. */
export function unreadPreviews(
  channels: readonly ChannelSummary[],
  dmProfiles: ReadonlyMap<string, PreviewProfile>,
  media: Parameters<typeof avatarMedia>[1],
) {
  const previews = new Map<string, UnreadDmPreview>();
  for (const channel of channels) {
    const identity =
      channel.channelType === "dm" && dmIdentity(channel.participants ?? []);
    if (!identity || !("face" in identity)) continue;
    const profile = dmProfiles.get(identity.face);
    previews.set(channel.id, {
      name: channel.name,
      src: avatarMedia(profile?.picture, media),
      isAgent: profile?.isAgent,
    });
  }
  return previews;
}

type EdgeTarget = {
  /** The row to reveal, or the card's unread row when the row is past its edge. */
  row: HTMLButtonElement;
  channelId: string;
};
type Edges = { above: EdgeTarget[]; below: EdgeTarget[] };
/** An unread destination and the element whose box places it. */
type Destination = EdgeTarget & {
  anchor: Element;
  cardBody?: HTMLElement | undefined;
};
type Box = Pick<DOMRectReadOnly, "top" | "bottom" | "width" | "height">;

function unreadScrollport(list: HTMLElement) {
  return list.querySelector<HTMLElement>("[data-sidebar-page-rows]") ?? list;
}

/** A scrollable contribution card body that clips rows independently of the outer sidebar list. */
function cardScrollContainer(
  anchor: Element,
  list: HTMLElement,
): HTMLElement | null {
  const body = anchor.closest<HTMLElement>("[data-contribution-body]");
  return body && body !== list && list.contains(body) ? body : null;
}

/** Rendered unread destinations in roster order, not another unread store. */
function unreadDestinations(list: HTMLElement): Destination[] {
  const destinations: Destination[] = [];
  const isCardPage = list.hasAttribute("data-sidebar-page-rows");
  const rows = new Set<HTMLButtonElement>();
  // Only conversations that need you earn a cue; ordinary backlog stays bold.
  for (const marker of list.querySelectorAll(NEEDS_YOU)) {
    const row = marker.closest("button");
    if (row && !row.closest("[data-card-leaving]")) rows.add(row);
  }
  for (const row of rows) {
    const channelId =
      row.dataset.channelId ??
      row.dataset.sidebarChannelId ??
      row.dataset.sidebarRowId ??
      (isCardPage ? row.dataset.soloChannelId : undefined);
    if (!channelId) continue;
    // A collapsed section represents its hidden rows at the summary.
    const closed = row
      .closest("[data-sidebar-section]")
      ?.querySelector("details:not([open])");
    // A row past a resized card's edge can't be scrolled to; the card's unread row
    // stands in for it, so the cue leads there.
    const clipped = !closed && row.closest("[data-card-clipped]") !== null;
    const unreadRow = clipped
      ? row
          .closest("[data-card-body]")
          ?.querySelector<HTMLButtonElement>("button[data-card-waiting]")
      : undefined;
    if (clipped && !unreadRow) continue;
    const anchor = closed?.querySelector("summary") ?? unreadRow ?? row;
    const cardBody = closed
      ? undefined
      : (cardScrollContainer(anchor, list) ?? undefined);
    destinations.push({ anchor, cardBody, row: unreadRow ?? row, channelId });
  }
  return destinations;
}

/** Sorts destinations to the cue above or below the list's view. */
function edgesOf(
  destinations: readonly Destination[],
  boxOf: (anchor: Element) => Box | undefined,
  view: Box,
): Edges {
  const edges: Edges = { above: [], below: [] };
  if (!view.height || !view.width) return edges;
  const visible = new Set<string>();
  for (const { anchor, cardBody, row, channelId } of destinations) {
    const rect = boxOf(anchor);
    if (!rect?.height || !rect.width) continue;
    const bodyRect = cardBody ? boxOf(cardBody) : undefined;
    if (cardBody && (!bodyRect?.height || !bodyRect.width)) continue;
    const target = { row, channelId };
    if (bodyRect && bodyRect.bottom <= view.top) {
      edges.above.push(target);
    } else if (bodyRect && bodyRect.top >= view.bottom) {
      edges.below.push(target);
    } else {
      const clipTop = bodyRect ? Math.max(view.top, bodyRect.top) : view.top;
      const clipBottom = bodyRect
        ? Math.min(view.bottom, bodyRect.bottom)
        : view.bottom;
      if (rect.bottom <= clipTop) edges.above.push(target);
      else if (rect.top >= clipBottom) edges.below.push(target);
      else visible.add(channelId);
    }
  }
  // Count destinations, not repeated rows. Any visible copy wins; otherwise
  // keep the nearest copy for reveal and for the avatar ordering.
  for (const edge of ["above", "below"] as const) {
    const seen = new Set(visible);
    const targets = edge === "above" ? edges[edge].reverse() : edges[edge];
    edges[edge] = targets.filter(({ channelId }) => {
      if (seen.has(channelId)) return false;
      seen.add(channelId);
      return true;
    });
    if (edge === "above") edges[edge].reverse();
  }
  return edges;
}

/** The edges now, from layout this reads. */
function unreadEdges(list: HTMLElement): Edges {
  const { top, width } = list.getBoundingClientRect();
  const height = list.clientHeight;
  return edgesOf(
    unreadDestinations(list),
    (anchor) => anchor.getBoundingClientRect(),
    { top, bottom: top + height, width, height },
  );
}

const sameEdges = (previous: Edges, next: Edges) =>
  (["above", "below"] as const).every(
    (edge) =>
      previous[edge].length === next[edge].length &&
      previous[edge].every(
        (target, i) =>
          target.row === next[edge][i]?.row &&
          target.channelId === next[edge][i]?.channelId,
      ),
  );

/**
 * One intersection observer at a time, rooted at the scrollport it was last
 * asked for. An observer's root is fixed, and an open card page scrolls its
 * own rows. Each pass asks once; later crossings come with their own pass.
 */
function scrollportObserver(
  onEntries: (entries: IntersectionObserverEntry[]) => void,
) {
  let observer: IntersectionObserver | undefined;
  let observedRoot: HTMLElement | undefined;
  return {
    /** The observer for `root`, or none where the engine has none. */
    for(root: HTMLElement) {
      if (typeof IntersectionObserver === "undefined") return undefined;
      if (observer && observedRoot === root) return observer;
      observer?.disconnect();
      observedRoot = root;
      const next: IntersectionObserver = new IntersectionObserver(
        (entries) => {
          next.disconnect();
          // A replaced or disposed observer's queued report is stale.
          if (next === observer) onEntries(entries);
        },
        { root },
      );
      observer = next;
      return next;
    },
    dispose() {
      observer?.disconnect();
      observer = undefined;
    },
  };
}

/**
 * Calls `report` with the edges after the next frame's layout. Agents change
 * rows all the time; an intersection observer gets their boxes from the
 * layout the engine does anyway, where reading them in the frame would lay
 * out each change early.
 */
function edgeWatch(
  scrollport: () => HTMLElement,
  report: (edges: Edges) => void,
) {
  let frame = 0;
  let destinations: Destination[] = [];
  const observers = scrollportObserver((entries) => {
    const view = entries[0]?.rootBounds;
    if (!view) return;
    const boxes = new Map(
      entries.map((entry) => [entry.target, entry.boundingClientRect]),
    );
    report(edgesOf(destinations, (anchor) => boxes.get(anchor), view));
  });
  const measure = () => {
    frame = 0;
    const root = scrollport();
    const observer = observers.for(root);
    if (!observer) return report(unreadEdges(root));
    // Collected in the frame, so every change before its layout counts.
    observer.disconnect();
    destinations = unreadDestinations(root);
    if (!destinations.length) return report({ above: [], below: [] });
    const observed = new Set<Element>();
    for (const { anchor, cardBody } of destinations) {
      observed.add(anchor);
      if (cardBody) observed.add(cardBody);
    }
    for (const target of observed) observer.observe(target);
  };
  return {
    schedule() {
      if (!frame) frame = requestAnimationFrame(measure);
    },
    dispose() {
      cancelAnimationFrame(frame);
      observers.dispose();
    },
  };
}

export function SidebarUnread({
  children,
  listRef,
  adjustScrollAnchor,
  captureScrollAnchor,
  dmPreviews,
  floatingAction,
}: {
  children: ReactNode;
  listRef?: RefObject<HTMLElement | null>;
  adjustScrollAnchor?: (top: number) => void;
  captureScrollAnchor?: RefObject<(() => void) | undefined>;
  dmPreviews?: ReadonlyMap<string, UnreadDmPreview>;
  floatingAction?: RefObject<HTMLDivElement | null> | undefined;
}) {
  const ownList = useRef<HTMLElement>(null);
  const list = listRef ?? ownList;
  const content = useRef<HTMLDivElement>(null);
  const upperCue = useRef<HTMLDivElement>(null);
  const lowerCue = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState<Edges>({ above: [], below: [] });
  useEffect(() => {
    const viewport = list.current;
    const rows = content.current;
    if (!viewport || !rows) return;
    const anchor = adjustScrollAnchor
      ? sidebarScrollAnchor(viewport, adjustScrollAnchor)
      : undefined;
    if (anchor) {
      viewport.style.overflowAnchor = "none";
      anchor.capture();
      if (captureScrollAnchor) captureScrollAnchor.current = anchor.capture;
    }
    let upperOffset = 0;
    const scrollport = () => {
      const port = unreadScrollport(viewport);
      // Only an open card page offsets the upper cue; the main list reads no layout here.
      const top =
        port === viewport
          ? 0
          : port.getBoundingClientRect().top -
            viewport.getBoundingClientRect().top;
      if (top !== upperOffset) {
        upperOffset = top;
        upperCue.current?.style.setProperty(
          "--unread-edge-top-offset",
          `${top}px`,
        );
        schedulePosition();
      }
      return port;
    };
    const watch = edgeWatch(scrollport, (next) =>
      setEdges((previous) => (sameEdges(previous, next) ? previous : next)),
    );
    const schedule = watch.schedule;
    const cue = lowerCue.current;
    const upper = upperCue.current;
    const action = floatingAction?.current;
    const sidebarFrame = viewport.closest<HTMLElement>("[data-sidebar-frame]");
    let positionFrame = 0;
    const schedulePosition = () => {
      if (!cue || !upper || !action || positionFrame) return;
      // The adjustments below change an observed width. Do them outside the
      // ResizeObserver delivery so each pass settles before another runs.
      positionFrame = requestAnimationFrame(() => {
        positionFrame = 0;
        upper.removeAttribute("data-beside-action");
        upper.removeAttribute("data-share-action-row");
        cue.removeAttribute("data-beside-action");
        cue.removeAttribute("data-share-action-row");
        sidebarFrame?.removeAttribute("data-stacked-cues");
        const cueRect = cue.getBoundingClientRect();
        const actionRect = action.getBoundingClientRect();
        const center = cueRect.left + cueRect.width / 2;
        // The floating row uses the same gap around New as below it.
        const gap =
          Number.parseFloat(getComputedStyle(action).insetBlockEnd) || 0;
        const available =
          2 * Math.max(center - actionRect.right, actionRect.left - center) -
          2 * gap;
        cue.removeAttribute("data-preview-limit");
        upper.removeAttribute("data-preview-limit");
        if (actionRect.width > 0 && cue.offsetWidth > available) {
          // Try the widest option first and drop the farthest avatars first.
          const previews = cue.querySelectorAll("[data-unread-dm]").length;
          for (
            let limit = previews - 1;
            limit >= 0 && cue.offsetWidth > available;
            limit--
          ) {
            cue.dataset.previewLimit = String(limit);
          }
        }
        const lifted = actionRect.width > 0 && cue.offsetWidth > available;
        cue.toggleAttribute("data-lifted", lifted);

        // Measure in the list frame so the entrance animation cannot change fit.
        const upperVisible = upper.dataset.visible === "true";
        const lowerVisible = cue.dataset.visible === "true";
        const upperEnd = upperVisible
          ? upper.offsetTop + upper.offsetHeight + gap
          : 0;
        if (lifted && cue.offsetTop < upperEnd) {
          cue.dataset.besideAction = "";
        }
        const actionTop = actionRect.top - viewport.getBoundingClientRect().top;
        if (
          upperVisible &&
          actionRect.width > 0 &&
          (upperEnd > actionTop || (lowerVisible && upperEnd > cue.offsetTop))
        ) {
          upper.dataset.besideAction = "";
          if (lowerVisible) {
            cue.dataset.besideAction = "";
            cue.dataset.shareActionRow = "split";
            upper.dataset.shareActionRow = "split";
            const clippedCount = [cue, upper].some((edge) => {
              const label = edge.querySelector(`.${styles.unreadEdgeLabel}`);
              return label && label.scrollWidth > label.clientWidth;
            });
            if (clippedCount) {
              cue.dataset.shareActionRow = "stacked";
              upper.dataset.shareActionRow = "stacked";
              sidebarFrame?.setAttribute("data-stacked-cues", "");
            }
          }
        }
        // The count outranks faces: drop the farthest faces before it clips.
        for (const edge of [upper, cue]) {
          const label = edge.querySelector(`.${styles.unreadEdgeLabel}`);
          if (!label) continue;
          const shown =
            Number(edge.dataset.previewLimit) ||
            edge.querySelectorAll("[data-unread-dm]").length;
          for (
            let limit = shown - 1;
            limit >= 0 && label.scrollWidth > label.clientWidth;
            limit--
          ) {
            edge.dataset.previewLimit = String(limit);
          }
        }
      });
    };
    const resize = new ResizeObserver(() => {
      anchor?.refresh();
      schedulePosition();
      schedule();
    });
    resize.observe(viewport);
    resize.observe(rows);
    if (cue && upper && action) {
      resize.observe(cue);
      resize.observe(upper);
      resize.observe(action);
      schedulePosition();
    }
    const indicatorTarget = (target: Node) =>
      (target instanceof Element ? target : target.parentElement)?.closest(
        "[data-channel-indicators]",
      ) !== null;
    const mutations = new MutationObserver((records) => {
      if (
        records.some(
          ({ target }) => cue?.contains(target) || upper?.contains(target),
        )
      )
        schedulePosition();
      if (
        records.some(
          ({ target }) => rows.contains(target) && !indicatorTarget(target),
        )
      ) {
        anchor?.refreshBeforePaint(
          records.some(
            ({ attributeName, target }) =>
              attributeName === "data-moving" &&
              target instanceof Element &&
              !target.hasAttribute("data-moving"),
          ),
        );
      }
      if (records.some(({ target }) => viewport.contains(target))) schedule();
    });
    mutations.observe(viewport, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: [
        "open",
        "hidden",
        "inert",
        "style",
        "class",
        "data-channel-needs-you",
        "data-channel-type",
        "data-channel-id",
        "data-sidebar-channel-id",
        "data-moving",
        "data-card-clipped",
        "data-card-leaving",
      ],
    });
    if (cue && upper && action) {
      for (const edge of [cue, upper]) {
        mutations.observe(edge, {
          subtree: true,
          childList: true,
          characterData: true,
          attributeFilter: ["data-visible"],
        });
      }
    }
    const scrolled = (event: Event) => {
      if (event.target === viewport) anchor?.scrolled();
      schedule();
    };
    // Scroll events from the open page are captured by the shared list.
    viewport.addEventListener("scroll", scrolled, {
      passive: true,
      capture: true,
    });
    schedule();
    return () => {
      watch.dispose();
      cancelAnimationFrame(positionFrame);
      resize.disconnect();
      mutations.disconnect();
      viewport.removeEventListener("scroll", scrolled, true);
      if (anchor) {
        anchor.dispose();
        if (captureScrollAnchor) captureScrollAnchor.current = undefined;
        viewport.style.removeProperty("overflow-anchor");
      }
      for (const edge of [cue, upper]) {
        edge?.removeAttribute("data-beside-action");
        edge?.removeAttribute("data-share-action-row");
      }
      sidebarFrame?.removeAttribute("data-stacked-cues");
      cue?.removeAttribute("data-lifted");
      cue?.removeAttribute("data-preview-limit");
      upper?.removeAttribute("data-preview-limit");
      upper?.style.removeProperty("--unread-edge-top-offset");
    };
  }, [list, floatingAction, adjustScrollAnchor, captureScrollAnchor]);
  const reveal = (edge: keyof Edges) => {
    const listViewport = list.current;
    if (!listViewport) return;
    const viewport = unreadScrollport(listViewport);
    // Recheck at activation: unread/roster changes may precede the queued frame.
    const targets = unreadEdges(viewport)[edge];
    const target = edge === "above" ? targets.at(-1) : targets[0];
    if (!target) return;
    let row: HTMLElement = target.row;
    const section = row.closest("[data-sidebar-section]");
    const disclosure = section?.querySelector("details");
    if (disclosure && !disclosure.open) {
      const heading = disclosure.querySelector<HTMLElement>("summary");
      if (heading && row.hasAttribute("data-solo-destination-id"))
        row = heading;
      else heading?.click();
    }
    requestAnimationFrame(() => {
      if (
        !viewport.isConnected ||
        !row.isConnected ||
        row.closest("[data-card-leaving]")
      )
        return;
      const cardBody = cardScrollContainer(row, viewport);
      if (cardBody) {
        const rowRect = row.getBoundingClientRect();
        const bodyRect = cardBody.getBoundingClientRect();
        const bodyHeight = cardBody.clientHeight || bodyRect.height;
        if (
          rowRect.top < bodyRect.top ||
          rowRect.bottom > bodyRect.top + bodyHeight
        ) {
          cardBody.scrollTop = Math.max(
            0,
            cardBody.scrollTop +
              (rowRect.top - bodyRect.top - (bodyHeight - rowRect.height) / 2),
          );
        }
      }
      const rect = row.getBoundingClientRect();
      viewport.scrollTop +=
        rect.top -
        viewport.getBoundingClientRect().top -
        (viewport.clientHeight - rect.height) / 2;
      if (viewport === listViewport) captureScrollAnchor?.current?.();
      // Continue keyboard navigation at the revealed row, not the start of the
      // roster. Its existing focus preparation still applies; focus is not selection.
      row.focus({ preventScroll: true });
    });
  };
  const edgeCues = (["above", "below"] as const).map((edge) => {
    const count = edges[edge].length;
    const nearestFirst =
      edge === "above" ? [...edges[edge]].reverse() : edges[edge];
    const previews = nearestFirst
      .flatMap(({ channelId }) => {
        const preview = dmPreviews?.get(channelId);
        return preview ? [{ channelId, ...preview }] : [];
      })
      .slice(0, 3);
    const Icon = edge === "above" ? ArrowUpIcon : ArrowDownIcon;
    return (
      <div
        ref={edge === "below" ? lowerCue : upperCue}
        className={styles.unreadEdge}
        data-edge={edge}
        key={edge}
        data-visible={count > 0}
        inert={count === 0}
        aria-hidden={count === 0}
      >
        <Button
          variant="prominent"
          aria-label={`${count} unread ${count === 1 ? "conversation" : "conversations"} ${edge}`}
          data-edge={edge}
          size="xs"
          shape="capsule"
          type="button"
          onClick={() => reveal(edge)}
        >
          <Icon size={15} aria-hidden="true" />
          {previews.length > 0 && (
            <span className={styles.unreadDmPreviews} aria-hidden="true">
              <span className={styles.unreadDmStack}>
                {previews.map((preview, index) => (
                  <span
                    key={preview.channelId}
                    className={styles.unreadDmAvatar}
                    data-unread-dm={preview.channelId}
                    style={{ zIndex: previews.length - index }}
                  >
                    <Avatar
                      src={preview.src}
                      alt=""
                      fallback={preview.name}
                      size="fill"
                      shape={preview.isAgent ? "squircle" : "circle"}
                    />
                  </span>
                ))}
              </span>
              <span>·</span>
            </span>
          )}
          <span className={styles.unreadEdgeLabel}>
            {count}
            <span className={styles.unreadEdgeSuffix}> unread</span>
          </span>
        </Button>
      </div>
    );
  });
  return (
    <SidebarList
      navigation={{ label: CONVERSATION_LIST_LABEL, ref: list }}
      contentRef={content}
      overlay={edgeCues}
      layer={<SidebarSubnavHost />}
    >
      {children}
    </SidebarList>
  );
}
