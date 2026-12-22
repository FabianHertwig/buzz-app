import {
  Plugin,
  PluginKey,
  Selection,
  TextSelection,
  type EditorState,
  type Transaction,
} from "prosemirror-state";
import { isHistoryTransaction, undoDepth } from "prosemirror-history";
import type { Node as EditorNode } from "prosemirror-model";
import {
  composerSchema,
  composerTeam,
  projectComposerDocument,
} from "./composer-document";
import { mentionBoundary, type MentionRecipient } from "./mention-draft";

/** Whether a tagged key is an agent's. */
export type KeepsAgent = (pubkey: string) => boolean;

type KeptState = {
  /** The draft holds only the agents a clear kept. */
  cleared: boolean;
  /** Agents an edit of the text after them kept, until the next edit, so a
   * pasted name that resolves to one of them is tagged once. */
  kept?: readonly string[];
  /** The draft each clear left, by its place in the undo history, so undo and
   * redo restore a clear and nothing that only reads the same. */
  clears: ReadonlyMap<number, EditorNode>;
};
type KeptChange = Pick<KeptState, "cleared" | "kept"> & {
  /** This transaction is the clear itself. */
  clears?: true;
};
const key = new PluginKey<KeptState>("composer-kept-agents");
/** Marks a paste's follow-up step that turns pasted handles into chips. */
const pasteMeta = "composer-paste-promotes";
/** Marks a delete or cut of the selection, the edits that can clear. */
const deleteMeta = "composer-deletes-selection";

/** Marks `tr` as part of the paste just made, not a new edit. */
export function continuesPaste(tr: Transaction) {
  return tr.setMeta(pasteMeta, true);
}

/** Marks `tr` as the person deleting or cutting the selection. */
export function deletesSelection(tr: Transaction) {
  return tr.setMeta(deleteMeta, true);
}

/** Whether the selection runs from the draft's first position to its last. A
 * Shift range stays a TextSelection, so this reads coverage, not the type. */
function coversDraft({
  selection,
  doc,
}: Pick<EditorState, "selection" | "doc">) {
  return (
    !selection.empty &&
    selection.from <= Selection.atStart(doc).from &&
    selection.to >= Selection.atEnd(doc).to
  );
}

/** The draft's first textblock and its position, through any list, quote or
 * other wrapper; none when a table or image comes first. */
function firstTextblock(doc: EditorNode) {
  let node: EditorNode | null = doc;
  let pos = -1;
  while (node && !node.isTextblock) {
    if (node.isLeaf) return;
    node = node.firstChild;
    pos++;
  }
  return node ? { node, pos } : undefined;
}

const isAgent = (recipient: MentionRecipient, agent: KeepsAgent) =>
  recipient.agent === true || agent(recipient.pubkey);

/** The agents tagged at `child`, as the chip that keeps them: one agent's
 * chip, or a team's when every member is an agent. In code, where one agent's
 * tag is text, it is the text its recipient mark covers. */
function agentsAt(child: EditorNode, agent: KeepsAgent) {
  const token = child.type === composerSchema.nodes.token;
  const team = token && composerTeam(child.attrs.team, child.attrs.source);
  if (team) {
    if (!team.members.every((member) => isAgent(member, agent))) return;
    return {
      keys: team.members.map((member) => member.pubkey),
      single: false,
      token: composerSchema.nodes.token.create({
        source: `@${team.name}`,
        team,
        editAsText: false,
      }),
    };
  }
  const recipient: MentionRecipient | null = token
    ? child.attrs.recipient
    : ((composerSchema.marks.recipient.isInSet(child.marks)?.attrs as
        | MentionRecipient
        | undefined) ?? null);
  if (!recipient || !isAgent(recipient, agent)) return;
  if (child.isText && child.text !== `@${recipient.name}`) return;
  const {
    pubkey,
    name,
    explicit,
    agent: chosen,
    automatic,
    seeded,
    seededFor,
  } = recipient;
  return {
    keys: [pubkey],
    single: true,
    token: composerSchema.nodes.token.create({
      source: `@${name}`,
      recipient: {
        pubkey,
        name,
        ...(explicit === true ? { explicit } : {}),
        ...(chosen === true ? { agent: chosen } : {}),
        ...(automatic === true ? { automatic } : {}),
        ...(seeded === true ? { seeded } : {}),
        ...(seeded === true && typeof seededFor === "string"
          ? { seededFor }
          : {}),
      },
      editAsText: false,
    }),
  };
}

/** The unbroken run of agent tags the draft starts with, spaces between them
 * allowed: the first text or other tag ends it. `after` is where what follows
 * them starts. */
function leadingAgents(doc: EditorNode, agent: KeepsAgent) {
  const block = firstTextblock(doc);
  if (!block) return;
  const agents: {
    token: EditorNode;
    keys: readonly string[];
    /** One agent's chip, not a team's. */
    single: boolean;
    from: number;
  }[] = [];
  let end = -1;
  let pos = block.pos + 1;
  for (let index = 0; index < block.node.childCount; index++) {
    const child = block.node.child(index);
    const tagged = agentsAt(child, agent);
    if (tagged) {
      agents.push({ ...tagged, from: pos });
      end = pos + child.nodeSize;
    } else if (!child.isText) break;
    else {
      const space = /^\s*/.exec(child.text ?? "")?.[0].length ?? 0;
      if (space < child.nodeSize) {
        pos += space;
        break;
      }
    }
    pos += child.nodeSize;
  }
  if (!agents.length) return;
  return { agents, end, after: pos };
}

/** Whether anything but space follows `end`. */
function hasRest(doc: EditorNode, end: number) {
  return /\S/.test(doc.textBetween(end, doc.content.size, "\n", "\ufffc"));
}

/** The agents a whole-draft selection leaves out: those the draft starts
 * with, when something follows them. */
function keptRun(doc: EditorNode, agent: KeepsAgent) {
  const run = leadingAgents(doc, agent);
  return run && hasRest(doc, run.end) ? run : undefined;
}

/** A selection covering the whole draft, narrowed to start after the agents
 * it starts with, so every command acts on what is highlighted. Null when
 * nothing narrows. */
export function narrowedSelection(
  state: Pick<EditorState, "selection" | "doc">,
  agent: KeepsAgent | undefined,
) {
  if (!agent || !coversDraft(state)) return null;
  const run = keptRun(state.doc, agent);
  if (!run) return null;
  const { anchor, head, from, to } = state.selection;
  const end = Selection.atEnd(state.doc).to;
  const $after = state.doc.resolve(run.after);
  const $end = state.doc.resolve(Math.min(to, end));
  // The endpoint at the start moves; the other keeps the range's direction.
  return anchor === from && head !== from
    ? TextSelection.between($after, $end)
    : TextSelection.between($end, $after);
}

/** Whether `state`'s selection is a narrowed whole-draft selection: from just
 * after the leading agents to the end. */
function keptSelection(state: EditorState, agent: KeepsAgent) {
  const { selection, doc } = state;
  // Read first: typing at a caret never walks the draft.
  if (selection.empty || selection.to < Selection.atEnd(doc).to) return;
  const run = keptRun(doc, agent);
  return run && selection.from === run.after ? run : undefined;
}

/** Where the leading agents tag one of `kept` again, last first. The space
 * after a repeat goes too, unless it is all that parts the text from a name. */
function repeatedAgents(
  doc: EditorNode,
  kept: ReadonlySet<string>,
  agent: KeepsAgent,
) {
  const seen = new Set<string>();
  const ranges: { from: number; to: number }[] = [];
  for (const { keys, single, from } of leadingAgents(doc, agent)?.agents ??
    []) {
    const [pubkey = ""] = keys;
    // A team is never a repeat: it says more than its members.
    if (!single) {
      for (const key of keys) seen.add(key);
      continue;
    }
    if (seen.has(pubkey) && kept.has(pubkey)) {
      const to = from + (doc.nodeAt(from)?.nodeSize ?? 0);
      const spaced = /\s$/.test(doc.resolve(from).nodeBefore?.text ?? "");
      const space = /^\s/.test(doc.resolve(to).nodeAfter?.text ?? "");
      ranges.unshift({ from, to: spaced && space ? to + 1 : to });
    }
    seen.add(pubkey);
  }
  return ranges;
}

/** Whether `next` is what a clear of `old`'s narrowed selection leaves: its
 * leading agents and nothing after them. */
function clears(
  next: EditorNode,
  run: { agents: readonly unknown[] },
  agent: KeepsAgent,
) {
  const left = leadingAgents(next, agent);
  return (
    !!left &&
    left.agents.length === run.agents.length &&
    !hasRest(next, left.end)
  );
}

/** The person's edit in `transactions`, not what plugins appended to it. */
function ownEdit(transactions: readonly Transaction[]) {
  const root = transactions[0];
  return root?.docChanged &&
    !isHistoryTransaction(root) &&
    !root.getMeta("appendedTransaction") &&
    !root.getMeta("composer-normalized") &&
    root.getMeta("addToHistory") !== false
    ? root
    : undefined;
}

/** Adds the space a replacement needs after the agents it follows. In
 * `@Mic, hello` the comma is selected too, so typing over it would join the
 * new word to the tag and end it. List this before the plugin that turns a
 * joined tag into text; the space joins the edit's undo step. */
export function keptAgentsSpacePlugin(agent: () => KeepsAgent | undefined) {
  return new Plugin({
    appendTransaction(transactions, old, state) {
      const isAgent = agent();
      if (!isAgent || !ownEdit(transactions)) return null;
      const run = keptSelection(old, isAgent);
      if (!run || run.after !== run.end) return null;
      let pos = run.end;
      for (const tr of transactions) pos = tr.mapping.map(pos, -1);
      const { draft, source } = projectComposerDocument(state.doc);
      return mentionBoundary(draft.text, source(pos))
        ? null
        : state.tr.replaceWith(pos, pos, composerSchema.text(" "));
    },
  });
}

/** Keeps the agents a draft starts with when the person selects the whole
 * draft: the selection narrows to start after them, so deleting, typing,
 * pasting and formatting act on what is highlighted. A delete that leaves only
 * them puts them in one plain paragraph with the caret after them, in the
 * same undo step. `agent` is read per change; without one, nothing narrows.
 * While `held()`, as during a mouse drag, the selection is left alone. */
export function keptAgentsPlugin(
  agent: () => KeepsAgent | undefined,
  held: () => boolean,
) {
  return new Plugin<KeptState>({
    key,
    state: {
      init: () => ({ cleared: false, clears: new Map() }),
      // history() comes first in the plugin list, so `next` has its new depth.
      apply(tr, value, _old, next) {
        const set: KeptChange | undefined = tr.getMeta(key);
        if (!tr.docChanged && !set) return value;
        const depth = undoDepth(next);
        if (isHistoryTransaction(tr))
          return {
            cleared: !!value.clears.get(depth)?.eq(next.doc),
            clears: value.clears,
          };
        let { clears } = value;
        // A new edit ends the clears that could have been redone here.
        if (tr.docChanged && tr.getMeta("addToHistory") !== false)
          clears = new Map([...clears].filter(([at]) => at < depth));
        if (set?.clears) clears = new Map(clears).set(depth, next.doc);
        if (set)
          return {
            cleared: set.cleared,
            ...(set.kept ? { kept: set.kept } : {}),
            clears,
          };
        // A settle or the paste's own chips are not a new edit.
        if (tr.getMeta("composer-normalized") || tr.getMeta(pasteMeta))
          return { ...value, clears };
        return { cleared: false, clears };
      },
    },
    appendTransaction(transactions, old, state) {
      const isAgent = agent();
      if (!isAgent) return null;
      const tr = state.tr;
      const edit = transactions.find((each) => each.docChanged);
      const root = ownEdit(transactions);
      const run = root ? keptSelection(old, isAgent) : undefined;
      const kept = run
        ? run.agents.flatMap(({ keys }) => keys)
        : key.getState(state)?.kept;
      if (run && root?.getMeta(deleteMeta) && clears(state.doc, run, isAgent)) {
        const { paragraph } = composerSchema.nodes;
        const cleared = paragraph.create(
          null,
          run.agents.flatMap(({ token }) => [token, composerSchema.text(" ")]),
        );
        if (!state.doc.eq(composerSchema.nodes.doc.create(null, cleared)))
          tr.replaceWith(0, tr.doc.content.size, cleared);
        tr.setSelection(Selection.atEnd(tr.doc));
        return tr.setMeta(key, {
          cleared: true,
          clears: true,
        } satisfies KeptChange);
      }
      if (run && kept)
        tr.setMeta(key, { cleared: false, kept } satisfies KeptChange);
      // A pasted name that resolved to an agent kept at the start is tagged once.
      const repeats =
        edit && kept ? repeatedAgents(tr.doc, new Set(kept), isAgent) : [];
      for (const { from, to } of repeats) tr.delete(from, to);
      if (repeats.length && !run)
        tr.setMeta("composer-normalized", true).setMeta("addToHistory", false);
      const narrowed = held() ? null : narrowedSelection(tr, isAgent);
      if (narrowed) tr.setSelection(narrowed);
      return tr.docChanged || narrowed || run ? tr : null;
    },
  });
}

/** Whether `transactions`, which made `state`, cleared the draft to its kept
 * agents, or undid or redid back to such a clear. */
export function clearedToAgents(
  transactions: readonly Transaction[],
  state: EditorState,
) {
  return (
    !!key.getState(state)?.cleared &&
    transactions.some(
      (tr) =>
        isHistoryTransaction(tr) ||
        (tr.getMeta(key) as KeptChange | undefined)?.clears,
    )
  );
}

/** Backspace right after a clear removes the last kept agent and its space in
 * one press, then the next. A draft otherwise keeps its two-press Backspace. */
export function removeKeptAgent(
  state: EditorState,
  agent: KeepsAgent | undefined,
) {
  const { selection, doc } = state;
  const end = Selection.atEnd(doc).from;
  if (
    !agent ||
    !key.getState(state)?.cleared ||
    !selection.empty ||
    selection.head !== end
  )
    return null;
  const run = leadingAgents(doc, agent);
  const last = run?.agents.at(-1);
  if (!run || !last || hasRest(doc, run.end)) return null;
  return state.tr
    .delete(last.from, end)
    .setMeta(key, { cleared: run.agents.length > 1 } satisfies KeptChange);
}
