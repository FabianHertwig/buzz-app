import { type ReactNode, type RefObject, useLayoutEffect, useRef } from "react";

export function NavigationSection({
  label,
  action,
  children,
}: {
  label?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section
      data-buzz-ui=""
      className="navigation-section"
      data-headingless={!label || undefined}
    >
      {(label || action) && (
        <NavigationSectionHeading actions={action}>
          {label && <h2 className="navigation-section-label">{label}</h2>}
        </NavigationSectionHeading>
      )}
      <div className="navigation-section-rows">{children}</div>
    </section>
  );
}

export type NavigationSectionTrailing = {
  accessory?: ReactNode;
  metadata?: ReactNode;
};

/**
 * One heading row: the label fills the available width and the actions hug the
 * trailing edge. Use "overlay" to keep the label width on hover. Use
 * "in-flow" when overlap would cover the label or its controls.
 *
 * `disclosure` headings collapse their section. Their label is the feature's
 * own disclosure trigger, or a non-collapsible `[data-static-heading]` label,
 * which keeps the row's inset as its hit area and focus ring. Quiet parts, `revealActions` or any descendant marked
 * `data-navigation-reveal` such as a chevron, appear on hover, keyboard focus,
 * and while a menu or popover from the heading is open. On touch, actions stay
 * visible beside the label. A stable trailing slot keeps its accessory mounted
 * when metadata changes. Metadata sets the hover target for an overlay reveal.
 * Plain `revealActions` that would cover the label wrap below it, and keep that
 * row while hidden, so revealing them never changes the height.
 */
export function NavigationSectionHeading({
  actions,
  disclosure = false,
  revealActions = false,
  trailing,
  children,
}: {
  actions?: ReactNode;
  disclosure?: boolean;
  revealActions?: boolean | "overlay" | "in-flow";
  trailing?: NavigationSectionTrailing | undefined;
  children?: ReactNode;
}) {
  const { accessory, metadata } = trailing ?? {};
  const hasMetadata = metadata != null && typeof metadata !== "boolean";
  const reserveSpace =
    hasMetadata || (accessory != null && typeof accessory !== "boolean");
  const swap = hasMetadata && !!actions && revealActions;
  const heading = useRef<HTMLDivElement>(null);
  const actionsBox = useRef<HTMLDivElement>(null);
  // Only plain revealed actions can wrap; an overlay or trailing slot keeps
  // its own space.
  useActionsRow(
    heading,
    actionsBox,
    revealActions === true && !!actions && !trailing,
  );
  return (
    <div
      ref={heading}
      className="navigation-section-heading"
      data-disclosure={disclosure || undefined}
    >
      <div className="navigation-section-heading-label">{children}</div>
      {!trailing && actions && (
        <div
          ref={actionsBox}
          className="navigation-section-heading-actions"
          data-navigation-reveal={revealActions || undefined}
        >
          {actions}
        </div>
      )}
      {trailing && (reserveSpace || actions) && (
        <div
          className="navigation-section-heading-trailing"
          data-reserve-space={reserveSpace || undefined}
          data-has-metadata={hasMetadata || undefined}
        >
          {accessory}
          {(hasMetadata || actions) && (
            <div
              className="navigation-section-heading-actions"
              data-has-metadata={hasMetadata || undefined}
              data-navigation-reveal={
                (!reserveSpace && revealActions) || undefined
              }
            >
              {hasMetadata && (
                <div
                  className="navigation-section-heading-metadata"
                  data-navigation-reveal-rest={swap || undefined}
                >
                  {metadata}
                </div>
              )}
              {actions && (
                <div
                  className="navigation-section-heading-buttons"
                  data-navigation-reveal={
                    (reserveSpace && revealActions) || undefined
                  }
                >
                  {actions}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

type HeadingRecord = {
  heading: HTMLDivElement;
  actions: HTMLDivElement;
  label: HTMLElement;
};

let sharedHeadingObserver: ResizeObserver | undefined;
let sharedHeadingObserverCtor: typeof ResizeObserver | undefined;
const headingByObserved = new WeakMap<Element, HeadingRecord>();
const activeHeadings = new Set<HeadingRecord>();

function measureHeadingsBatch(records: Iterable<HeadingRecord>) {
  // Phase 1: filter visible headings in a read-only pass before mutating any
  // attributes so resizing N sections pays 1 layout pass instead of N + 1.
  const active: HeadingRecord[] = [];
  for (const record of records) {
    if (!record.heading.isConnected) continue;
    // A hidden heading has no layout to ask; keep the last answer, so it
    // shows again at its old height instead of a reserved row for a frame.
    if (!record.heading.getClientRects().length) continue;
    active.push(record);
  }
  if (!active.length) return;
  for (const record of active) {
    record.heading.setAttribute("data-actions-measure", "");
  }
  // Phase 2: read wrapped geometry for every active heading before mutating.
  const results = active.map(
    ({ actions, label }) =>
      // Actions with no box yet (an empty slot) take no row; their zero
      // rectangle would read as wrapped above the viewport.
      actions.getClientRects().length > 0 &&
      actions.getBoundingClientRect().top >=
        label.getBoundingClientRect().bottom - 0.5,
  );
  // Phase 3: restore and apply data-actions-row across all headings.
  for (let i = 0; i < active.length; i++) {
    const heading = active[i]?.heading;
    if (!heading) continue;
    heading.removeAttribute("data-actions-measure");
    heading.toggleAttribute("data-actions-row", results[i]);
  }
}

function getSharedHeadingObserver() {
  if (
    !sharedHeadingObserver ||
    sharedHeadingObserverCtor !== globalThis.ResizeObserver
  ) {
    sharedHeadingObserverCtor = globalThis.ResizeObserver;
    sharedHeadingObserver = new ResizeObserver((entries) => {
      const batch = new Set<HeadingRecord>();
      if (Array.isArray(entries) && entries.length) {
        for (const entry of entries) {
          const record = headingByObserved.get(entry.target);
          if (record) batch.add(record);
        }
      } else {
        for (const record of activeHeadings) batch.add(record);
      }
      if (batch.size) measureHeadingsBatch(batch);
    });
  }
  return sharedHeadingObserver;
}

/**
 * Marks a heading whose revealed actions wrap below the label, so CSS keeps
 * their row while they are hidden. It asks layout itself: lay the actions out
 * as revealed, see whether they wrap, and restore it, all before paint.
 */
function useActionsRow(
  headingRef: RefObject<HTMLDivElement | null>,
  actionsRef: RefObject<HTMLDivElement | null>,
  enabled: boolean,
) {
  useLayoutEffect(() => {
    const heading = headingRef.current;
    const actions = actionsRef.current;
    if (
      !enabled ||
      !heading ||
      !actions ||
      typeof ResizeObserver === "undefined"
    )
      return;
    const label = heading.firstElementChild as HTMLElement;
    const record: HeadingRecord = { heading, actions, label };
    const resize = getSharedHeadingObserver();
    activeHeadings.add(record);
    let observed: Element[] = [];
    const unobserveAll = () => {
      for (const target of observed) {
        if (typeof resize.unobserve === "function") resize.unobserve(target);
        headingByObserved.delete(target);
      }
      observed = [];
    };
    const observe = () => {
      unobserveAll();
      // Hidden buttons keep their size, so text scale reaches them too.
      const next: Element[] = [heading, ...actions.children];
      for (const target of next) {
        headingByObserved.set(target, record);
        resize.observe(target);
      }
      observed = next;
      measureHeadingsBatch([record]);
    };
    const mutations = new MutationObserver(observe);
    mutations.observe(actions, { childList: true });
    observe();
    return () => {
      activeHeadings.delete(record);
      unobserveAll();
      if (typeof resize.unobserve !== "function" && !activeHeadings.size) {
        resize.disconnect();
      }
      mutations.disconnect();
      heading.removeAttribute("data-actions-row");
    };
  }, [headingRef, actionsRef, enabled]);
}
