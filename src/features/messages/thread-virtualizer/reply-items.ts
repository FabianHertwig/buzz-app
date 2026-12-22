import type { ChannelMessage } from "../../relay/contracts";
import { relayedRuns } from "../activity-groups";
import {
  type ActivityPresentation,
  activityPresentation,
} from "../activity-presentation";
import {
  continuesMessageGroup,
  type GutterRun,
  publicMessageNeighbor,
} from "../message-grouping";
import type { replyTree } from "../reply-tree";
import {
  STRUCTURAL_ESTIMATES,
  type ThreadProjection,
  type ThreadReplyItem,
} from "./types";

export type ThreadReplyItemsOptions = Readonly<{
  root: ChannelMessage | undefined;
  loadedRows: readonly ChannelMessage[];
  tree: ReturnType<typeof replyTree>;
  branchReplies: ReadonlyMap<string, readonly ChannelMessage[]>;
  seeking: boolean;
  activity: Parameters<typeof activityPresentation>[1];
  agents: Parameters<typeof activityPresentation>[2];
  expanded: ReadonlySet<string>;
  expandedActivity: ReadonlySet<string>;
  topLevelGutterRuns?: readonly GutterRun[] | undefined;
  topLevelGutterIds?: ReadonlySet<string> | undefined;
  minimized?: ReadonlyMap<string, unknown>;
  separate?: ReadonlySet<string>;
  relayExclusions?: ReadonlySet<string>;
  lineRow: string | null | undefined;
  joinsLive: boolean;
  lastMessageId: string | undefined;
  rowOwnsSurface?: ((row: ChannelMessage) => boolean) | undefined;
  stabilizeGroup?:
    | ((group: ActivityPresentation) => ActivityPresentation)
    | undefined;
  unread: (id: string) => boolean;
}>;

/**
 * Project the thread's full reply display order once so grouping, continuations,
 * day dividers, and folded runs stay invariant to which rows are mounted.
 */
export function projectThreadReplyItems(
  options: ThreadReplyItemsOptions,
): ThreadProjection {
  const { root, tree, expanded, expandedActivity, lineRow } = options;
  const rootId = root?.id;
  const ownerOf = new Map<string, string>();
  const activityGroups: ActivityPresentation[] = [];
  let previousReply: ChannelMessage | undefined = root;
  let previousParent: string | undefined;
  let previousDay = root
    ? new Date(root.createdAt * 1000).toDateString()
    : undefined;

  function project(
    parent: string | undefined,
    owner: string | undefined,
    depth: number,
  ): ThreadReplyItem[] {
    const siblings = tree.children.get(parent) ?? [];
    // Outcome captions stay within one displayed level, so a collapsed branch
    // cannot hide the reply that owns a request's outcome.
    const requestRows = new Map(siblings.map((row) => [row.id, row]));
    if (parent === undefined && root) requestRows.set(root.id, root);
    const presentation = activityPresentation(
      siblings,
      options.activity,
      options.agents,
      parent ?? rootId,
      // A failure with replies needs its own visible branch controls.
      (failure) => !tree.children.get(failure.id)?.length,
      options.loadedRows,
      options.separate,
    );
    const levelGutterRuns =
      parent === undefined ? (options.topLevelGutterRuns ?? []) : [];
    const levelGutterIds =
      parent === undefined ? options.topLevelGutterIds : undefined;
    const shows = (group: { ids: readonly string[] }) =>
      group.ids.every((id) => !tree.children.get(id)?.length);
    const levelActivityGroups = presentation.groups
      .filter(shows)
      .map((group) => options.stabilizeGroup?.(group) ?? group);
    for (const group of levelActivityGroups) activityGroups.push(group);
    const groups = [
      ...levelGutterRuns.filter(shows),
      ...levelActivityGroups,
      ...relayedRuns(
        siblings,
        lineRow ?? undefined,
        options.relayExclusions ?? levelGutterIds,
      ).filter(shows),
    ];
    const grouped = new Map(
      groups.flatMap((group) => {
        const entry = {
          group,
          openHistory: group.ids.some((id) => expandedActivity.has(id)),
        };
        return group.ids.map((id) => [id, entry] as const);
      }),
    );
    const items: ThreadReplyItem[] = [];
    for (const [index, row] of siblings.entries()) {
      const groupedEntry = grouped.get(row.id);
      const group = groupedEntry?.group;
      const openHistory = groupedEntry?.openHistory ?? false;
      ownerOf.set(row.id, owner ?? group?.ids[0] ?? row.id);
      if (group && group.ids[0] !== row.id) {
        if (openHistory) {
          if (depth === 0)
            previousDay = new Date(row.createdAt * 1000).toDateString();
          previousReply = row;
          previousParent = parent;
        }
        continue;
      }
      const nextRow =
        row.audience === "agents"
          ? siblings[index + 1]
          : publicMessageNeighbor(siblings, index, 1, levelGutterIds);
      const children = tree.children.get(row.id);
      const previousRow =
        row.audience === "agents"
          ? previousReply
          : publicMessageNeighbor(siblings, index, -1, levelGutterIds);
      const continuation =
        !!previousReply &&
        previousReply !== root &&
        previousParent === parent &&
        continuesMessageGroup(previousRow, row, options.minimized);
      // Only the directly rendered row above: an activity group drawn in
      // between keeps its own gap.
      const previousOwnsSurface =
        continuation &&
        !!previousRow &&
        previousRow === previousReply &&
        (options.rowOwnsSurface?.(previousRow) ?? false);
      // Day dividers mark only the top level. A branch's replies can be later
      // than the next top-level reply, so dividers inside one would read out of
      // order; the top level compares with its own previous row.
      const currentDay = new Date(row.createdAt * 1000).toDateString();
      const day = depth === 0 && previousDay !== currentDay;
      if (depth === 0) previousDay = currentDay;
      previousReply =
        children?.length && !expanded.has(row.id) ? undefined : row;
      previousParent = parent;
      const descendants = options.branchReplies.get(row.id) ?? [];
      const unreadCount = descendants.filter((reply) =>
        options.unread(reply.id),
      ).length;
      const stackNext =
        presentation.bubbleAnchors.has(row.id) ||
        (options.joinsLive && row.id === options.lastMessageId) ||
        (!!nextRow &&
          continuesMessageGroup(row, nextRow, options.minimized) &&
          !children?.length);
      const unreadLine = !parent && row.id === lineRow;
      const nextUnitRow = siblings[index + (group ? group.ids.length : 1)];
      const unreadAfter = !parent && !!lineRow && nextUnitRow?.id === lineRow;
      const orphanNote =
        !parent &&
        !!rootId &&
        !options.seeking &&
        !!row.replyParentId &&
        row.replyParentId !== rootId &&
        !requestRows.has(row.replyParentId);
      const projectedChildren =
        children?.length && expanded.has(row.id)
          ? project(row.id, owner ?? row.id, depth + 1)
          : [];
      const estimateKind =
        group && !openHistory && !projectedChildren.length
          ? "collapsedRun"
          : (group && openHistory) || projectedChildren.length > 0
            ? "expandedUnit"
            : "singleMessage";
      const rowActivity = presentation.byRow.get(row.id);
      const effectiveContainer = group ? "history" : rowActivity?.container;
      const isExecutionFailure =
        row.notice === "execution-failure" &&
        !row.edited &&
        !row.attachments.length;
      // Stacked continuations share the previous reply's avatar so nested
      // branch hooks and spines skip them while non-bubble rows keep theirs.
      const replyContinuation =
        !group &&
        (isExecutionFailure
          ? effectiveContainer === "history" &&
            !rowActivity?.showAuthor &&
            continuation
          : row.relayedFrom?.verified
            ? false
            : row.audience === "agents"
              ? effectiveContainer === "bubble"
              : continuation);
      const estimate = STRUCTURAL_ESTIMATES[estimateKind];
      items.push({
        id: row.id,
        row,
        depth,
        continuation,
        replyContinuation,
        previousOwnsSurface,
        stackNext,
        day,
        unreadLine,
        unreadAfter,
        previousId: previousRow?.id ?? rootId,
        nextId: nextRow?.id,
        orphanNote,
        descendants,
        unreadCount,
        openHistory,
        estimateKind,
        estimate,
        group,
        presentation,
        requestRows,
        children: projectedChildren,
      });
    }
    return items;
  }

  const items = project(undefined, undefined, 0);
  // Resolve collapsed-branch descendants transitively to their top-level unit.
  for (const child of tree.parents.keys()) {
    if (ownerOf.has(child)) continue;
    const trail: string[] = [child];
    const seen = new Set<string>([child]);
    let cursor = child;
    let resolved = child;
    while (true) {
      const parent = tree.parents.get(cursor);
      if (!parent || seen.has(parent)) {
        resolved = cursor;
        break;
      }
      const known = ownerOf.get(parent);
      if (known !== undefined) {
        resolved = known;
        break;
      }
      seen.add(parent);
      trail.push(parent);
      cursor = parent;
    }
    for (const id of trail) ownerOf.set(id, resolved);
  }

  return { items, ownerOf, activityGroups };
}

/**
 * Whether a reply people see is in a top-level unit below this reply's that is
 * not mounted, so the rows on the page cannot tell that it is there.
 */
export function unmountedBelow(
  { items, ownerOf }: ThreadProjection,
  replies: readonly ChannelMessage[],
  mounted: readonly { id: string }[],
  id: string,
): boolean {
  const from = items.findIndex((item) => item.id === ownerOf.get(id));
  if (from < 0) return false;
  const missing = new Set(items.slice(from + 1).map((item) => item.id));
  for (const row of mounted) missing.delete(row.id);
  return replies.some(
    (reply) =>
      reply.audience !== "agents" && missing.has(ownerOf.get(reply.id) ?? ""),
  );
}
