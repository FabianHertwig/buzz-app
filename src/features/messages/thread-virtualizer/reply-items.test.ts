import { describe, expect, it } from "vitest";
import type { ChannelMessage } from "../../relay/contracts";
import { replyTree } from "../reply-tree";
import {
  projectThreadReplyItems,
  type ThreadReplyItemsOptions,
  unmountedBelow,
} from "./reply-items";
import { STRUCTURAL_ESTIMATES } from "./types";

const DAY1 = Math.floor(new Date(2026, 0, 10, 12, 0, 0).getTime() / 1000);
const DAY2 = Math.floor(new Date(2026, 0, 11, 12, 0, 0).getTime() / 1000);

function message(
  id: string,
  overrides: Partial<ChannelMessage> = {},
): ChannelMessage {
  return {
    id,
    channelId: "channel-1",
    authorId: "alice",
    createdAt: DAY1,
    content: id,
    replyCount: 0,
    participants: [],
    mentions: [],
    attachments: [],
    reactions: [],
    ...overrides,
  };
}

function buildBranchReplies(
  replies: readonly ChannelMessage[],
  tree: ReturnType<typeof replyTree>,
) {
  const branches = new Map<string, ChannelMessage[]>();
  for (const reply of replies) {
    for (const ancestor of tree.ancestors(reply.id)) {
      const list = branches.get(ancestor) ?? [];
      list.push(reply);
      branches.set(ancestor, list);
    }
  }
  return branches;
}

function project(
  replies: readonly ChannelMessage[],
  overrides: Partial<ThreadReplyItemsOptions> = {},
) {
  const root =
    "root" in overrides ? overrides.root : message("root", { createdAt: DAY1 });
  const tree = overrides.tree ?? replyTree(replies, root?.id);
  const branchReplies =
    overrides.branchReplies ?? buildBranchReplies(replies, tree);
  const loadedRows =
    overrides.loadedRows ?? (root ? [root, ...replies] : [...replies]);
  return projectThreadReplyItems({
    root,
    loadedRows,
    tree,
    branchReplies,
    seeking: false,
    activity: undefined,
    agents: undefined,
    expanded: new Set(),
    expandedActivity: new Set(),
    lineRow: undefined,
    joinsLive: false,
    lastMessageId: undefined,
    unread: () => false,
    ...overrides,
  });
}

describe("projectThreadReplyItems", () => {
  it("tracks day dividers only at depth 0 so later branch replies do not shift top-level days", () => {
    const root = message("root", { createdAt: DAY1 });
    const top1 = message("top1", {
      replyParentId: root.id,
      createdAt: DAY1 + 60,
    });
    const childNextDay = message("child-next-day", {
      replyParentId: top1.id,
      createdAt: DAY2 + 60,
    });
    const top2 = message("top2", {
      replyParentId: root.id,
      createdAt: DAY1 + 120,
    });
    const top3 = message("top3", {
      replyParentId: root.id,
      createdAt: DAY2 + 120,
    });

    const { items } = project([top1, childNextDay, top2, top3], {
      root,
      expanded: new Set([top1.id]),
    });

    expect(items.map((item) => [item.id, item.day])).toEqual([
      ["top1", false],
      ["top2", false],
      ["top3", true],
    ]);
    expect(items[0]?.children).toHaveLength(1);
    expect(items[0]?.children[0]?.depth).toBe(1);
    expect(items[0]?.children[0]?.day).toBe(false);

    // Without a root, previousDay starts undefined so the first reply starts a day.
    const withoutRoot = project([top1, top2], { root: undefined });
    expect(withoutRoot.items.map((item) => [item.id, item.day])).toEqual([
      ["top1", true],
      ["top2", false],
    ]);
  });

  it("computes continuation and stackNext across root, collapsed/expanded branches, live tail, and bubble anchors", () => {
    const root = message("root", { authorId: "alice", createdAt: DAY1 });
    const r1 = message("r1", {
      authorId: "alice",
      replyParentId: root.id,
      createdAt: DAY1 + 10,
    });
    const r2 = message("r2", {
      authorId: "alice",
      replyParentId: root.id,
      createdAt: DAY1 + 20,
    });
    const branch = message("branch", {
      authorId: "alice",
      replyParentId: root.id,
      createdAt: DAY1 + 30,
    });
    const b1 = message("b1", {
      authorId: "alice",
      replyParentId: branch.id,
      createdAt: DAY1 + 40,
    });
    const b2 = message("b2", {
      authorId: "alice",
      replyParentId: branch.id,
      createdAt: DAY1 + 50,
    });
    const afterBranch = message("after-branch", {
      authorId: "alice",
      replyParentId: root.id,
      createdAt: DAY1 + 60,
    });
    const agentPublic = message("agent-public", {
      authorId: "agent-1",
      replyParentId: root.id,
      createdAt: DAY1 + 70,
    });
    const agentStep = message("agent-step", {
      authorId: "agent-1",
      audience: "agents",
      replyParentId: root.id,
      createdAt: DAY1 + 80,
    });
    const tail = message("tail", {
      authorId: "agent-1",
      replyParentId: root.id,
      createdAt: DAY1 + 90,
    });
    const replies = [
      r1,
      r2,
      branch,
      b1,
      b2,
      afterBranch,
      agentPublic,
      agentStep,
      tail,
    ];

    const collapsed = project(replies, {
      root,
      agents: new Set(["agent-1"]),
      joinsLive: true,
      lastMessageId: tail.id,
    });
    const byId = new Map(collapsed.items.map((item) => [item.id, item]));
    // First reply never continues root.
    expect(byId.get("r1")?.continuation).toBe(false);
    expect(byId.get("r1")?.stackNext).toBe(true);
    expect(byId.get("r2")?.continuation).toBe(true);
    expect(byId.get("r2")?.stackNext).toBe(true);
    // Branch parent has children, so it does not stack into the next sibling,
    // and collapsing it resets previousReply so afterBranch cannot continue it.
    expect(byId.get("branch")?.continuation).toBe(true);
    expect(byId.get("branch")?.stackNext).toBe(false);
    expect(byId.get("branch")?.estimate).toBe(
      STRUCTURAL_ESTIMATES.singleMessage,
    );
    expect(byId.get("after-branch")?.continuation).toBe(false);
    // Agent public reply is a bubble anchor for its following agent-only step.
    expect(byId.get("agent-public")?.stackNext).toBe(true);
    // Tail joins live typing indicator.
    expect(byId.get("tail")?.stackNext).toBe(true);

    // Expanding the branch keeps b1 non-continuing, b2 continuing b1, and
    // afterBranch non-continuing (previousParent was branch.id).
    const expanded = project(replies, {
      root,
      agents: new Set(["agent-1"]),
      expanded: new Set([branch.id]),
    });
    const expandedBranch = expanded.items.find((item) => item.id === branch.id);
    expect(expandedBranch?.estimate).toBe(STRUCTURAL_ESTIMATES.expandedUnit);
    expect(
      expandedBranch?.children.map((child) => [
        child.id,
        child.continuation,
        child.stackNext,
      ]),
    ).toEqual([
      ["b1", false, true],
      ["b2", true, false],
    ]);
    expect(
      expanded.items.find((item) => item.id === afterBranch.id)?.continuation,
    ).toBe(false);
  });

  it("folds activity runs and relayed runs under first-member keys with structural estimates and parity on expansion", () => {
    const root = message("root", { authorId: "alice", createdAt: DAY1 });
    const req1 = message("req1", {
      authorId: "alice",
      replyParentId: root.id,
      createdAt: DAY1 + 10,
    });
    const act1 = message("act1", {
      authorId: "agent-a",
      audience: "agents",
      replyParentId: root.id,
      request: req1.id,
      createdAt: DAY1 + 20,
    });
    const act2 = message("act2", {
      authorId: "agent-b",
      audience: "agents",
      replyParentId: root.id,
      request: req1.id,
      createdAt: DAY1 + 30,
    });
    const actNextReq = message("act-next", {
      authorId: "agent-b",
      audience: "agents",
      replyParentId: root.id,
      request: root.id,
      createdAt: DAY1 + 40,
    });
    const rel1 = message("rel1", {
      authorId: "bridge",
      replyParentId: root.id,
      createdAt: DAY1 + 50,
      relayedFrom: { agent: "agent-ops", verified: true },
    });
    const rel2 = message("rel2", {
      authorId: "bridge",
      replyParentId: root.id,
      createdAt: DAY1 + 60,
      relayedFrom: { agent: "agent-ops", verified: true },
    });
    const rel3 = message("rel3", {
      authorId: "bridge",
      replyParentId: root.id,
      createdAt: DAY1 + 70,
      relayedFrom: { agent: "agent-ops", verified: true },
    });
    const rel4 = message("rel4", {
      authorId: "bridge",
      replyParentId: root.id,
      createdAt: DAY1 + 80,
      relayedFrom: { agent: "agent-ops", verified: true },
    });

    const replies = [req1, act1, act2, actNextReq, rel1, rel2, rel3, rel4];
    const collapsed = project(replies, {
      root,
      agents: new Set(["agent-a", "agent-b"]),
      // lineRow splits the relayed run so rel3 starts a second run.
      lineRow: rel3.id,
    });

    expect(collapsed.items.map((item) => item.id)).toEqual([
      "req1",
      "act1",
      "act-next",
      "rel1",
      "rel3",
    ]);
    const actItem = collapsed.items.find((item) => item.id === "act1");
    expect(actItem?.group?.ids).toEqual(["act1", "act2"]);
    expect(actItem?.openHistory).toBe(false);
    expect(actItem?.estimate).toBe(STRUCTURAL_ESTIMATES.collapsedRun);
    // Collapsed: act2 was skipped so act-next compared against act1 (agent-a != agent-b).
    expect(
      collapsed.items.find((item) => item.id === "act-next")?.continuation,
    ).toBe(false);

    const relRun1 = collapsed.items.find((item) => item.id === "rel1");
    const relRun2 = collapsed.items.find((item) => item.id === "rel3");
    expect(relRun1?.group?.ids).toEqual(["rel1", "rel2"]);
    expect(relRun1?.estimate).toBe(STRUCTURAL_ESTIMATES.collapsedRun);
    expect(relRun2?.group?.ids).toEqual(["rel3", "rel4"]);
    expect(relRun2?.unreadLine).toBe(true);

    // Expanding via a non-first member ID opens the whole run under the same first-member key.
    const expanded = project(replies, {
      root,
      agents: new Set(["agent-a", "agent-b"]),
      expandedActivity: new Set(["act2", "rel2"]),
      lineRow: rel3.id,
    });
    expect(expanded.items.map((item) => item.id)).toEqual([
      "req1",
      "act1",
      "act-next",
      "rel1",
      "rel3",
    ]);
    const expandedAct = expanded.items.find((item) => item.id === "act1");
    expect(expandedAct?.openHistory).toBe(true);
    expect(expandedAct?.estimate).toBe(STRUCTURAL_ESTIMATES.expandedUnit);
    // Expanded parity with ThreadPanel: act2 updates previousReply so act-next continues agent-b.
    expect(
      expanded.items.find((item) => item.id === "act-next")?.continuation,
    ).toBe(true);
    expect(expanded.items.find((item) => item.id === "rel1")?.estimate).toBe(
      STRUCTURAL_ESTIMATES.expandedUnit,
    );

    // A run member with child replies disables folding for that run.
    const replyToAct = message("reply-to-act", {
      authorId: "alice",
      replyParentId: act2.id,
      createdAt: DAY1 + 35,
    });
    const unfolded = project([req1, act1, act2, replyToAct], {
      root,
      agents: new Set(["agent-a", "agent-b"]),
    });
    expect(unfolded.items.map((item) => [item.id, item.group])).toEqual([
      ["req1", undefined],
      ["act1", undefined],
      ["act2", undefined],
    ]);
  });

  it("computes transitive descendants, unreadCount, and ownerOf across multi-level collapsed/expanded trees and folded runs", () => {
    const root = message("root", { createdAt: DAY1 });
    const topCollapsed = message("top-collapsed", {
      replyParentId: root.id,
      createdAt: DAY1 + 10,
    });
    const d1 = message("d1", {
      replyParentId: topCollapsed.id,
      createdAt: DAY1 + 20,
    });
    const d2 = message("d2", {
      replyParentId: d1.id,
      createdAt: DAY1 + 30,
    });
    const d3 = message("d3", {
      replyParentId: d2.id,
      createdAt: DAY1 + 40,
    });
    const topExpanded = message("top-expanded", {
      replyParentId: root.id,
      createdAt: DAY1 + 50,
    });
    const branchAct1 = message("branch-act-1", {
      authorId: "agent-a",
      audience: "agents",
      replyParentId: topExpanded.id,
      createdAt: DAY1 + 60,
    });
    const branchAct2 = message("branch-act-2", {
      authorId: "agent-a",
      audience: "agents",
      replyParentId: topExpanded.id,
      createdAt: DAY1 + 70,
    });
    const topAct1 = message("top-act-1", {
      authorId: "agent-a",
      audience: "agents",
      replyParentId: root.id,
      createdAt: DAY1 + 80,
    });
    const topAct2 = message("top-act-2", {
      authorId: "agent-a",
      audience: "agents",
      replyParentId: root.id,
      createdAt: DAY1 + 90,
    });

    // Synthetic multi-level tree where tree.parents inserts deeper nodes BEFORE their parents.
    const parents = new Map<string, string>([
      [d3.id, d2.id],
      [d2.id, d1.id],
      [d1.id, topCollapsed.id],
      [branchAct1.id, topExpanded.id],
      [branchAct2.id, topExpanded.id],
    ]);
    const children = new Map<string | undefined, ChannelMessage[]>([
      [undefined, [topCollapsed, topExpanded, topAct1, topAct2]],
      [topCollapsed.id, [d1]],
      [d1.id, [d2]],
      [d2.id, [d3]],
      [topExpanded.id, [branchAct1, branchAct2]],
    ]);
    const syntheticTree: ReturnType<typeof replyTree> = {
      parents,
      children,
      ancestors(id: string) {
        const result: string[] = [];
        let cursor = parents.get(id);
        while (cursor) {
          result.push(cursor);
          cursor = parents.get(cursor);
        }
        return result;
      },
    };
    const replies = [
      topCollapsed,
      d1,
      d2,
      d3,
      topExpanded,
      branchAct1,
      branchAct2,
      topAct1,
      topAct2,
    ];
    const unreadIds = new Set([d2.id, d3.id]);

    const { items, ownerOf } = project(replies, {
      root,
      tree: syntheticTree,
      agents: new Set(["agent-a"]),
      expanded: new Set([topExpanded.id]),
      unread: (id) => unreadIds.has(id),
    });

    // Transitive branchReplies counts d2 and d3 even though only d1 is a direct child.
    const collapsedItem = items.find((item) => item.id === topCollapsed.id);
    expect(collapsedItem?.descendants.map((row) => row.id)).toEqual([
      d1.id,
      d2.id,
      d3.id,
    ]);
    expect(collapsedItem?.unreadCount).toBe(2);

    // Every reply (at every depth and inside folded runs) maps to its top-level unit ID.
    expect(ownerOf.has(root.id)).toBe(false);
    expect(ownerOf.get(topCollapsed.id)).toBe(topCollapsed.id);
    expect(ownerOf.get(d1.id)).toBe(topCollapsed.id);
    expect(ownerOf.get(d2.id)).toBe(topCollapsed.id);
    expect(ownerOf.get(d3.id)).toBe(topCollapsed.id);
    expect(ownerOf.get(topExpanded.id)).toBe(topExpanded.id);
    expect(ownerOf.get(branchAct1.id)).toBe(topExpanded.id);
    expect(ownerOf.get(branchAct2.id)).toBe(topExpanded.id);
    expect(ownerOf.get(topAct1.id)).toBe(topAct1.id);
    expect(ownerOf.get(topAct2.id)).toBe(topAct1.id);
  });

  it("matches ThreadPanel unreadLine, orphanNote, and cross-level loadedRows request attribution", () => {
    const root = message("root", { authorId: "alice", createdAt: DAY1 });
    const orphan = message("orphan", {
      authorId: "alice",
      replyParentId: "missing-parent",
      createdAt: DAY1 + 10,
    });
    const branch = message("branch", {
      authorId: "alice",
      replyParentId: root.id,
      createdAt: DAY1 + 20,
    });
    const nestedClaim = message("nested-claim", {
      authorId: "agent-a",
      audience: "agents",
      replyParentId: branch.id,
      // Signed claim naming a human request loaded at top level (root).
      request: root.id,
      createdAt: DAY1 + 30,
    });
    const act1 = message("act1", {
      authorId: "agent-a",
      audience: "agents",
      replyParentId: root.id,
      createdAt: DAY1 + 40,
    });
    const act2 = message("act2", {
      authorId: "agent-a",
      audience: "agents",
      replyParentId: root.id,
      createdAt: DAY1 + 50,
    });

    const replies = [orphan, branch, nestedClaim, act1, act2];
    const normal = project(replies, {
      root,
      agents: new Set(["agent-a"]),
      expanded: new Set([branch.id]),
      // lineRow on a non-first activity member is not hoisted onto the run's first member.
      lineRow: act2.id,
    });
    expect(normal.items.find((item) => item.id === orphan.id)?.orphanNote).toBe(
      true,
    );
    expect(normal.items.find((item) => item.id === branch.id)?.orphanNote).toBe(
      false,
    );
    expect(normal.items.find((item) => item.id === act1.id)?.unreadLine).toBe(
      false,
    );
    // Nested row receives cross-level request attribution via loadedRows.
    const branchItem = normal.items.find((item) => item.id === branch.id);
    expect(
      branchItem?.children[0]?.presentation.byRow.get(nestedClaim.id)
        ?.requestId,
    ).toBe(root.id);
    expect(branchItem?.children[0]?.unreadLine).toBe(false);

    // Seeking suppresses orphanNote; lineRow on a top-level unit sets unreadLine.
    const whileSeeking = project(replies, {
      root,
      agents: new Set(["agent-a"]),
      seeking: true,
      lineRow: branch.id,
    });
    expect(
      whileSeeking.items.find((item) => item.id === orphan.id)?.orphanNote,
    ).toBe(false);
    expect(
      whileSeeking.items.find((item) => item.id === branch.id)?.unreadLine,
    ).toBe(true);
  });
});

it("finds an older reply people see below a nested newest one only while it is not mounted", () => {
  const first = message("first", { replyParentId: "root" });
  const below = message("below", {
    replyParentId: "root",
    createdAt: DAY1 + 1,
  });
  const note = message("note", {
    replyParentId: "root",
    createdAt: DAY1 + 2,
    audience: "agents",
  });
  const newest = message("newest", {
    replyParentId: first.id,
    createdAt: DAY1 + 3,
  });
  const replies = [first, below, note, newest];
  const projection = project(replies, { expanded: new Set([first.id]) });
  const from = (id: string, mounted: ChannelMessage[]) =>
    unmountedBelow(projection, replies, mounted, id);

  expect(from(newest.id, [first])).toBe(true);
  expect(from(newest.id, [first, below])).toBe(false);
  expect(from(below.id, [below])).toBe(false);
});
