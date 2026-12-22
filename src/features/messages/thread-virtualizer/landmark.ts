import { contentSelector } from "../useFloatingActionBar";

export { contentSelector };

export type Place = {
  id: string;
  top: number;
  owner?: true;
  group?: true;
};

export type Landmark = Place & {
  line: boolean;
  messagePlace?: Place;
};

export function ownerElement(node: Node | null): HTMLElement | null {
  return (
    (node instanceof Element
      ? node
      : node?.parentElement
    )?.closest<HTMLElement>("[data-owner]") ?? null
  );
}

// Where a group's content starts. An older page can move a preceding same-day
// divider off the group wrapper onto an earlier reply: the mark/content holds
// the reader's place, not the wrapper's outer edge.
function groupContentElement(group: HTMLElement): HTMLElement {
  const candidate =
    group.querySelector<HTMLElement>("[data-gutter-run]") ??
    (group.lastElementChild instanceof HTMLElement
      ? group.lastElementChild
      : null);
  if (
    candidate &&
    (hasMeasuredBox(candidate.getBoundingClientRect()) ||
      !hasMeasuredBox(group.getBoundingClientRect()))
  ) {
    return candidate;
  }
  return group;
}

export function landmarkOffset(
  pane: HTMLElement,
  row: HTMLElement,
  line: boolean,
  group = false,
): number {
  const content = line
    ? row
    : group
      ? groupContentElement(row)
      : (row.querySelector(contentSelector) ?? row);
  return content.getBoundingClientRect().top - pane.getBoundingClientRect().top;
}

export function scrollCover(pane: HTMLElement, row: HTMLElement): number {
  return (
    (Number.parseFloat(getComputedStyle(pane).scrollPaddingTop) || 0) +
    (Number.parseFloat(getComputedStyle(row).scrollMarginTop) || 0)
  );
}

const hiddenFromReader = (node: HTMLElement): boolean =>
  !!node.closest("[hidden], [data-held-root]");

export function messageElement(
  pane: HTMLElement,
  id: string,
): HTMLElement | undefined {
  const candidates =
    typeof CSS !== "undefined" && typeof CSS.escape === "function"
      ? pane.querySelectorAll<HTMLElement>(
          `[data-message-id="${CSS.escape(id)}"]`,
        )
      : pane.querySelectorAll<HTMLElement>("[data-message-id]");
  for (const row of candidates) {
    if (row.dataset.messageId === id && !hiddenFromReader(row)) return row;
  }
  return undefined;
}

export function groupElement(
  pane: HTMLElement,
  id: string,
): HTMLElement | undefined {
  const candidates =
    typeof CSS !== "undefined" && typeof CSS.escape === "function"
      ? pane.querySelectorAll<HTMLElement>(
          `[data-activity-group-id="${CSS.escape(id)}"]`,
        )
      : pane.querySelectorAll<HTMLElement>("[data-activity-group-id]");
  for (const group of candidates) {
    if (group.dataset.activityGroupId === id && !hiddenFromReader(group)) {
      return group;
    }
  }
  return undefined;
}

export function findLandmark(
  pane: HTMLElement,
  anchor: Landmark,
  ownerOf?: ReadonlyMap<string, string>,
): HTMLElement | undefined {
  if (anchor.line) {
    const line = pane.querySelector<HTMLElement>(
      "[data-new-messages-boundary]",
    );
    return line && !line.closest("[hidden]") ? line : undefined;
  }
  if (anchor.group) {
    const direct = groupElement(pane, anchor.id);
    if (direct) return direct;
    const mergedId = ownerOf?.get(anchor.id);
    if (mergedId && mergedId !== anchor.id) {
      const merged = groupElement(pane, mergedId);
      if (merged) return merged;
    }
    return messageElement(pane, anchor.id);
  }
  return messageElement(pane, anchor.id);
}

export function intersectsViewport(
  pane: HTMLElement,
  row: HTMLElement,
): boolean {
  const port = pane.getBoundingClientRect();
  const box = row.getBoundingClientRect();
  return box.bottom > port.top && box.top < port.bottom;
}

function hasMeasuredBox(rect: DOMRect): boolean {
  return rect.height > 0 || rect.top !== 0 || rect.bottom !== 0;
}

export function firstReadingRow(pane: HTMLElement): HTMLElement | undefined {
  const viewport = pane.getBoundingClientRect();
  const list =
    pane.querySelector<HTMLOListElement>("[data-thread-rows] > ol") ??
    pane.querySelector<HTMLOListElement>("ol");

  // Mounted `<ol>` children stay strictly in logical display order, so binary
  // search locates the first viewport-intersecting unit in O(log N) layout reads.
  const owners = list?.children;
  if (owners && owners.length > 0) {
    let lo = 0;
    let hi = owners.length;
    let ordered = true;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const node = owners[mid];
      if (!(node instanceof HTMLElement)) {
        ordered = false;
        break;
      }
      const rect = node.getBoundingClientRect();
      if (!hasMeasuredBox(rect)) {
        ordered = false;
        break;
      }
      if (rect.bottom > viewport.top) hi = mid;
      else lo = mid + 1;
    }

    if (ordered) {
      let firstEmptyOwner: HTMLElement | undefined;
      let firstBelow: HTMLElement | undefined;
      for (let i = lo; i < owners.length; i++) {
        const owner = owners[i];
        if (!(owner instanceof HTMLElement)) continue;
        const ownerRect = owner.getBoundingClientRect();
        if (ownerRect.top >= viewport.bottom) {
          for (const row of owner.querySelectorAll<HTMLElement>(
            "[data-message-id]",
          )) {
            if (!hiddenFromReader(row)) {
              firstBelow ??= row;
              break;
            }
          }
          break;
        }
        if (ownerRect.bottom <= viewport.top || owner.closest("[hidden]")) {
          continue;
        }
        let hasMessage = false;
        for (const row of owner.querySelectorAll<HTMLElement>(
          "[data-message-id]",
        )) {
          hasMessage = true;
          if (hiddenFromReader(row)) continue;
          const box = row.getBoundingClientRect();
          if (box.bottom <= viewport.top) continue;
          if (box.top >= viewport.bottom) {
            firstBelow ??= row;
            continue;
          }
          return row;
        }
        if (!hasMessage) firstEmptyOwner ??= owner;
      }
      if (firstEmptyOwner) return firstEmptyOwner;

      const root = pane.querySelector<HTMLElement>("[data-message-id]");
      if (root && !list.contains(root) && !hiddenFromReader(root)) {
        const box = root.getBoundingClientRect();
        if (box.bottom > viewport.top && box.top < viewport.bottom) return root;
        if (box.top >= viewport.bottom) return root;
      }
      return firstBelow;
    }
  }

  let firstVisible: HTMLElement | undefined;
  let firstBelow: HTMLElement | undefined;

  for (const row of pane.querySelectorAll<HTMLElement>("[data-message-id]")) {
    const box = row.getBoundingClientRect();
    if (box.bottom <= viewport.top || hiddenFromReader(row)) continue;
    if (box.top >= viewport.bottom) {
      firstBelow ??= row;
      continue;
    }
    firstVisible ??= row;
    if (row.closest("[data-owner]")) return row;
  }
  for (const node of pane.querySelectorAll<HTMLElement>("[data-owner]")) {
    const rect = node.getBoundingClientRect();
    if (
      rect.bottom > viewport.top &&
      rect.top < viewport.bottom &&
      !node.closest("[hidden]") &&
      !node.querySelector("[data-message-id]")
    ) {
      return node;
    }
  }
  if (firstVisible) return firstVisible;
  return firstBelow;
}

export function captureLandmark(
  pane: HTMLElement,
  preferred?: HTMLElement,
  line = false,
): Landmark | undefined {
  const row = preferred ?? firstReadingRow(pane);
  if (!row || hiddenFromReader(row)) return undefined;
  if (!line && row.dataset.activityGroupId) {
    return {
      id: row.dataset.activityGroupId,
      top: landmarkOffset(pane, row, false, true),
      line: false,
      group: true,
    };
  }
  const owner = row.closest<HTMLElement>("[data-owner]");
  const id = line
    ? (owner?.dataset.owner ??
      row.parentElement?.querySelector<HTMLElement>("[data-message-id]")
        ?.dataset.messageId)
    : (row.dataset.messageId ?? row.dataset.owner);
  if (!id) return undefined;
  if (!line && row === owner) {
    return {
      id,
      top: landmarkOffset(pane, row, true),
      line: false,
      owner: true,
    };
  }
  const anchor: Landmark = { id, top: landmarkOffset(pane, row, line), line };
  if (line) {
    // A visit restores message content. The opening's divider can disappear
    // before Back/Forward returns to it, and its top differs from the byline.
    const message =
      owner &&
      [...owner.querySelectorAll<HTMLElement>("[data-message-id]")].find(
        (node) => !hiddenFromReader(node),
      );
    if (message?.dataset.messageId) {
      anchor.messagePlace = {
        id: message.dataset.messageId,
        top: landmarkOffset(pane, message, false),
      };
    }
  }
  return anchor;
}
