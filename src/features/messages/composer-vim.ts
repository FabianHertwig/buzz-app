import {
  Plugin,
  PluginKey,
  TextSelection,
  type EditorState,
  type Transaction,
} from "prosemirror-state";
import { Decoration, DecorationSet, type EditorView } from "prosemirror-view";
import { closeHistory, redo, undo } from "prosemirror-history";
import type {
  Fragment,
  Mark,
  Node as EditorNode,
  Slice,
} from "prosemirror-model";

export type ComposerInputMode = "standard" | "vim";
export type VimMode = "normal" | "insert" | "visual" | "visual-line";

export type VimState = Readonly<{
  enabled: boolean;
  mode: VimMode;
  pending: string;
}>;

type VimOperator = "d" | "c" | "y";
type FindKind = "f" | "F" | "t" | "T";

type VimRegister = Readonly<{
  text: string;
  linewise: boolean;
  slice?: Slice | null;
  lineFragments?: readonly Fragment[] | null;
}>;

type FindCommand = Readonly<{
  kind: FindKind;
  char: string;
}>;

type VimPluginState = Readonly<{
  enabled: boolean;
  mode: VimMode;
  /** Operator awaiting a motion or text object (d, c, y). */
  operator: VimOperator | null;
  /** Numeric count prefix accumulated before an operator or motion. */
  count: string;
  /** Numeric count accumulated after an operator (e.g. d2w). */
  motionCount: string;
  /** Second-stage prefix key: "g", "i", "a", "f", "F", "t", "T", "r". */
  awaiting: "g" | "i" | "a" | FindKind | "r" | null;
  /** Visual anchor in document positions (unit start). */
  visualAnchor: number | null;
  /** Preferred column index for vertical j/k navigation. */
  desiredCol: number | null;
  /** Last yanked/deleted register content. */
  register: VimRegister;
  /** Last f/F/t/T find command for ; and , repeat. */
  lastFind: FindCommand | null;
}>;

type Unit = Readonly<{
  from: number;
  to: number;
  char: string;
  isAtom: boolean;
}>;

type LineInfo = Readonly<{
  index: number;
  from: number;
  to: number;
  blockPos: number;
  blockNode: EditorNode;
  /** Position of the separator immediately before this line (if same block), else null. */
  sepBefore: { from: number; to: number } | null;
  /** Position of the separator immediately after this line (if same block), else null. */
  sepAfter: { from: number; to: number } | null;
  units: readonly Unit[];
}>;

type CursorLocation = Readonly<{
  line: LineInfo;
  col: number;
}>;

type MotionResult = Readonly<{
  /** Target position (unit start, or line.to for empty line). */
  pos: number;
  /** Target line index. */
  lineIndex: number;
  /** Whether the motion is linewise (j, k, gg, G). */
  linewise?: boolean;
  /** Whether the motion includes the character at target pos in operator-pending mode (e, E, $, f, t, %). */
  inclusive?: boolean;
  /** Whether to update desiredCol (false for j/k). */
  keepDesiredCol?: boolean;
}>;

export type ComposerVimOptions = Readonly<{
  isEnabled: () => boolean;
  isEditable: () => boolean;
  isPopupOpen: () => boolean;
  cursorClass: string;
  cursorEolClass: string;
  onStateChange?: (state: VimState | null) => void;
}>;

type VimMeta =
  | { type: "set-enabled"; enabled: boolean }
  | { type: "set-mode"; mode: VimMode }
  | { type: "patch"; patch: Partial<VimPluginState> };

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const INITIAL_REGISTER: VimRegister = { text: "", linewise: false };

function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) {
    throw new RangeError(
      `Index ${index} out of bounds (length ${items.length})`,
    );
  }
  return item;
}

function initialPluginState(enabled: boolean): VimPluginState {
  return {
    enabled,
    mode: "insert",
    operator: null,
    count: "",
    motionCount: "",
    awaiting: null,
    visualAnchor: null,
    desiredCol: null,
    register: INITIAL_REGISTER,
    lastFind: null,
  };
}

function pendingDisplay(state: VimPluginState): string {
  return `${state.count}${state.operator ?? ""}${state.motionCount}${state.awaiting ?? ""}`;
}

function toPublicState(state: VimPluginState): VimState | null {
  if (!state.enabled) return null;
  return {
    enabled: true,
    mode: state.mode,
    pending: pendingDisplay(state),
  };
}

function samePublicState(a: VimState | null, b: VimState | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.enabled === b.enabled && a.mode === b.mode && a.pending === b.pending
  );
}

function clearPending(
  patch: Partial<VimPluginState> = {},
): Partial<VimPluginState> {
  return {
    operator: null,
    count: "",
    motionCount: "",
    awaiting: null,
    ...patch,
  };
}

export const composerVimPluginKey = new PluginKey<VimPluginState>(
  "composer-vim",
);

export function getComposerVimState(state: EditorState): VimState | null {
  const pluginState = composerVimPluginKey.getState(state);
  return pluginState ? toPublicState(pluginState) : null;
}

export function setComposerVimEnabled(
  view: EditorView,
  enabled: boolean,
): void {
  const current = composerVimPluginKey.getState(view.state);
  if (!current || current.enabled === enabled) return;
  const meta: VimMeta = { type: "set-enabled", enabled };
  view.dispatch(
    view.state.tr
      .setMeta(composerVimPluginKey, meta)
      .setMeta("addToHistory", false),
  );
}

export function setComposerVimMode(view: EditorView, mode: VimMode): void {
  const current = composerVimPluginKey.getState(view.state);
  if (!current?.enabled || current.mode === mode) return;
  const meta: VimMeta = { type: "set-mode", mode };
  view.dispatch(
    view.state.tr
      .setMeta(composerVimPluginKey, meta)
      .setMeta("addToHistory", false),
  );
}

// ---------------------------------------------------------------------------
// Document Line & Unit Model
// ---------------------------------------------------------------------------

function extractLines(doc: EditorNode): LineInfo[] {
  const lines: LineInfo[] = [];

  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;

    const blockStart = pos + 1;
    let lineFrom = blockStart;
    let units: Unit[] = [];
    let sepBefore: { from: number; to: number } | null = null;

    const flushLine = (
      lineTo: number,
      sepAfter: { from: number; to: number } | null,
    ) => {
      lines.push({
        index: lines.length,
        from: lineFrom,
        to: lineTo,
        blockPos: pos,
        blockNode: node,
        sepBefore,
        sepAfter,
        units,
      });
      units = [];
    };

    let offset = blockStart;
    node.forEach((child) => {
      if (child.isText && child.text) {
        const text = child.text;
        for (const { segment, index } of graphemes.segment(text)) {
          const charFrom = offset + index;
          const charTo = charFrom + segment.length;
          if (segment === "\n" || segment === "\r\n") {
            const sep = { from: charFrom, to: charTo };
            flushLine(charFrom, sep);
            lineFrom = charTo;
            sepBefore = sep;
          } else {
            units.push({
              from: charFrom,
              to: charTo,
              char: segment,
              isAtom: false,
            });
          }
        }
        offset += child.nodeSize;
      } else if (child.type.name === "hard_break") {
        const sep = { from: offset, to: offset + child.nodeSize };
        flushLine(offset, sep);
        offset += child.nodeSize;
        lineFrom = offset;
        sepBefore = sep;
      } else if (child.isInline) {
        units.push({
          from: offset,
          to: offset + child.nodeSize,
          char: "\uFFFC",
          isAtom: true,
        });
        offset += child.nodeSize;
      } else {
        offset += child.nodeSize;
      }
    });

    flushLine(offset, null);
    return false;
  });

  return lines;
}

function locatePos(
  lines: readonly LineInfo[],
  pos: number,
  clampNormal: boolean,
): CursorLocation | null {
  if (!lines.length) return null;

  let line = at(lines, lines.length - 1);
  for (const candidate of lines) {
    if (pos >= candidate.from && pos <= candidate.to) {
      line = candidate;
      break;
    }
    if (pos < candidate.from) {
      line = candidate;
      break;
    }
  }

  if (!line.units.length) return { line, col: 0 };

  for (let i = 0; i < line.units.length; i++) {
    const unit = at(line.units, i);
    if (pos >= unit.from && pos < unit.to) {
      return { line, col: i };
    }
  }

  const lastCol = clampNormal ? line.units.length - 1 : line.units.length;
  return { line, col: lastCol };
}

function unitPos(line: LineInfo, col: number): number {
  if (!line.units.length) return line.from;
  if (col <= 0) return at(line.units, 0).from;
  if (col >= line.units.length) return line.to;
  return at(line.units, col).from;
}

function clampNormalPos(doc: EditorNode, pos: number): number {
  const lines = extractLines(doc);
  const loc = locatePos(lines, pos, true);
  if (!loc) return pos;
  return unitPos(loc.line, loc.col);
}

function firstNonBlankCol(line: LineInfo): number {
  for (let i = 0; i < line.units.length; i++) {
    const u = at(line.units, i);
    if (u.isAtom || !/\s/.test(u.char)) return i;
  }
  return 0;
}

function lineText(line: LineInfo): string {
  return line.units.map((u) => u.char).join("");
}

// ---------------------------------------------------------------------------
// Word & Text Object Classification
// ---------------------------------------------------------------------------

type CharClass = "space" | "word" | "punct";

function classifyChar(unit: Unit, bigWord: boolean): CharClass {
  if (unit.isAtom) return "word";
  if (/\s/.test(unit.char)) return "space";
  if (bigWord) return "word";
  if (/[\p{L}\p{N}_]/u.test(unit.char)) return "word";
  return "punct";
}

type FlatUnit = Readonly<{
  unit: Unit;
  lineIndex: number;
  col: number;
}>;

function flattenUnits(lines: readonly LineInfo[]): FlatUnit[] {
  const flat: FlatUnit[] = [];
  for (const line of lines) {
    for (let col = 0; col < line.units.length; col++) {
      flat.push({ unit: at(line.units, col), lineIndex: line.index, col });
    }
  }
  return flat;
}

function findFlatIndex(
  flat: readonly FlatUnit[],
  lineIndex: number,
  col: number,
): number {
  for (let i = 0; i < flat.length; i++) {
    const item = at(flat, i);
    if (item.lineIndex === lineIndex && item.col === col) return i;
    if (item.lineIndex > lineIndex) return Math.max(0, i - 1);
  }
  return Math.max(0, flat.length - 1);
}

function moveWordForward(
  lines: readonly LineInfo[],
  loc: CursorLocation,
  count: number,
  bigWord: boolean,
  operator: VimOperator | null,
): MotionResult {
  const forOperator = operator !== null;
  const forChange = operator === "c";
  const flat = flattenUnits(lines);
  if (!flat.length) {
    return { pos: loc.line.from, lineIndex: loc.line.index };
  }

  let idx: number;
  let remainingSteps = count;

  if (loc.line.units.length === 0) {
    if (forOperator) {
      return { pos: loc.line.from, lineIndex: loc.line.index };
    }
    const firstAfter = flat.findIndex(
      (item) => item.lineIndex > loc.line.index,
    );
    if (firstAfter === -1) {
      return { pos: loc.line.from, lineIndex: loc.line.index };
    }
    idx = firstAfter;
    while (
      idx < flat.length &&
      classifyChar(at(flat, idx).unit, bigWord) === "space"
    ) {
      idx++;
    }
    if (idx >= flat.length) {
      const last = at(flat, flat.length - 1);
      return { pos: last.unit.from, lineIndex: last.lineIndex };
    }
    remainingSteps = count - 1;
  } else {
    idx = findFlatIndex(flat, loc.line.index, loc.col);
  }

  for (let step = 0; step < remainingSteps; step++) {
    const isLastStep = step === remainingSteps - 1;
    const startLine = at(flat, idx).lineIndex;
    const startClass = classifyChar(at(flat, idx).unit, bigWord);

    // In `cw` / `cW`, stop at the inclusive end of the current word on the
    // final step when starting on a non-whitespace character, preserving
    // any separating whitespace.
    if (forChange && isLastStep && startClass !== "space") {
      while (
        idx + 1 < flat.length &&
        at(flat, idx + 1).lineIndex === startLine &&
        classifyChar(at(flat, idx + 1).unit, bigWord) === startClass
      ) {
        idx++;
      }
      const target = at(flat, idx);
      return {
        pos: target.unit.from,
        lineIndex: target.lineIndex,
        inclusive: true,
      };
    }

    if (idx >= flat.length - 1) {
      if (forOperator) {
        const last = at(flat, flat.length - 1);
        return { pos: last.unit.to, lineIndex: last.lineIndex };
      }
      break;
    }
    // Advance past current word/punct class
    if (startClass !== "space") {
      while (
        idx < flat.length &&
        at(flat, idx).lineIndex === startLine &&
        classifyChar(at(flat, idx).unit, bigWord) === startClass
      ) {
        idx++;
      }
    }
    // On the final operator-motion step, stay on the current line instead of
    // consuming the newline and leading indentation of the next line.
    if (forOperator && isLastStep) {
      while (
        idx < flat.length &&
        at(flat, idx).lineIndex === startLine &&
        classifyChar(at(flat, idx).unit, bigWord) === "space"
      ) {
        idx++;
      }
      if (idx >= flat.length || at(flat, idx).lineIndex !== startLine) {
        return { pos: at(lines, startLine).to, lineIndex: startLine };
      }
      break;
    }
    // Skip whitespace
    while (
      idx < flat.length &&
      classifyChar(at(flat, idx).unit, bigWord) === "space"
    ) {
      idx++;
    }
    if (idx >= flat.length) {
      const last = at(flat, flat.length - 1);
      return {
        pos: forOperator ? last.unit.to : last.unit.from,
        lineIndex: last.lineIndex,
      };
    }
  }

  const target = at(flat, Math.min(idx, flat.length - 1));
  return { pos: target.unit.from, lineIndex: target.lineIndex };
}

function moveWordBackward(
  lines: readonly LineInfo[],
  loc: CursorLocation,
  count: number,
  bigWord: boolean,
): MotionResult {
  const flat = flattenUnits(lines);
  if (!flat.length) {
    return { pos: loc.line.from, lineIndex: loc.line.index };
  }

  let idx: number;
  if (loc.line.units.length === 0) {
    const firstAfter = flat.findIndex(
      (item) => item.lineIndex > loc.line.index,
    );
    idx = firstAfter === -1 ? flat.length : firstAfter;
    if (idx === 0) {
      return { pos: loc.line.from, lineIndex: loc.line.index };
    }
  } else {
    idx = findFlatIndex(flat, loc.line.index, loc.col);
  }
  for (let step = 0; step < count; step++) {
    if (idx <= 0) {
      idx = 0;
      break;
    }
    idx--;
    while (idx > 0 && classifyChar(at(flat, idx).unit, bigWord) === "space") {
      idx--;
    }
    const targetClass = classifyChar(at(flat, idx).unit, bigWord);
    const targetLine = at(flat, idx).lineIndex;
    while (
      idx > 0 &&
      at(flat, idx - 1).lineIndex === targetLine &&
      classifyChar(at(flat, idx - 1).unit, bigWord) === targetClass
    ) {
      idx--;
    }
  }

  const target = at(flat, idx);
  return { pos: target.unit.from, lineIndex: target.lineIndex };
}

function moveWordEnd(
  lines: readonly LineInfo[],
  loc: CursorLocation,
  count: number,
  bigWord: boolean,
): MotionResult {
  const flat = flattenUnits(lines);
  if (!flat.length) {
    return { pos: loc.line.from, lineIndex: loc.line.index, inclusive: true };
  }

  let idx: number;
  if (loc.line.units.length === 0) {
    const firstAfter = flat.findIndex(
      (item) => item.lineIndex > loc.line.index,
    );
    if (firstAfter === -1) {
      return { pos: loc.line.from, lineIndex: loc.line.index, inclusive: true };
    }
    idx = firstAfter - 1;
  } else {
    idx = findFlatIndex(flat, loc.line.index, loc.col);
  }
  for (let step = 0; step < count; step++) {
    if (idx >= flat.length - 1) {
      idx = flat.length - 1;
      break;
    }
    idx++;
    while (
      idx < flat.length - 1 &&
      classifyChar(at(flat, idx).unit, bigWord) === "space"
    ) {
      idx++;
    }
    const targetClass = classifyChar(at(flat, idx).unit, bigWord);
    const targetLine = at(flat, idx).lineIndex;
    while (
      idx < flat.length - 1 &&
      at(flat, idx + 1).lineIndex === targetLine &&
      classifyChar(at(flat, idx + 1).unit, bigWord) === targetClass
    ) {
      idx++;
    }
  }

  const target = at(flat, idx);
  return {
    pos: target.unit.from,
    lineIndex: target.lineIndex,
    inclusive: true,
  };
}

function findCharOnLine(
  loc: CursorLocation,
  kind: FindKind,
  char: string,
  count: number,
  repeat = false,
): MotionResult | null {
  const { line, col } = loc;
  const units = line.units;
  if (!units.length) return null;

  const forward = kind === "f" || kind === "t";
  const till = kind === "t" || kind === "T";
  let found = -1;
  let remaining = count;

  if (forward) {
    const startCol =
      repeat &&
      till &&
      col + 1 < units.length &&
      !at(units, col + 1).isAtom &&
      at(units, col + 1).char === char
        ? col + 2
        : col + 1;
    for (let i = startCol; i < units.length; i++) {
      if (!at(units, i).isAtom && at(units, i).char === char) {
        remaining--;
        if (remaining === 0) {
          found = i;
          break;
        }
      }
    }
    if (found < 0) return null;
    const targetCol = till ? Math.max(col, found - 1) : found;
    return {
      pos: at(units, targetCol).from,
      lineIndex: line.index,
      inclusive: true,
    };
  }

  const startCol =
    repeat &&
    till &&
    col - 1 >= 0 &&
    !at(units, col - 1).isAtom &&
    at(units, col - 1).char === char
      ? col - 2
      : col - 1;
  for (let i = startCol; i >= 0; i--) {
    if (!at(units, i).isAtom && at(units, i).char === char) {
      remaining--;
      if (remaining === 0) {
        found = i;
        break;
      }
    }
  }
  if (found < 0) return null;
  const targetCol = till ? Math.min(col, found + 1) : found;
  return {
    pos: at(units, targetCol).from,
    lineIndex: line.index,
    inclusive: false,
  };
}

const MATCHING_BRACKETS: Readonly<
  Record<string, { pair: string; dir: 1 | -1 }>
> = {
  "(": { pair: ")", dir: 1 },
  ")": { pair: "(", dir: -1 },
  "[": { pair: "]", dir: 1 },
  "]": { pair: "[", dir: -1 },
  "{": { pair: "}", dir: 1 },
  "}": { pair: "{", dir: -1 },
};

function findMatchingBracket(
  lines: readonly LineInfo[],
  loc: CursorLocation,
): MotionResult | null {
  if (loc.line.units.length === 0) return null;
  const flat = flattenUnits(lines);
  if (!flat.length) return null;

  let idx = findFlatIndex(flat, loc.line.index, loc.col);
  if (at(flat, idx).lineIndex !== loc.line.index) return null;
  // If cursor isn't on a bracket, scan forward on the current line for one
  if (!MATCHING_BRACKETS[at(flat, idx).unit.char]) {
    let scan = idx;
    while (
      scan < flat.length &&
      at(flat, scan).lineIndex === loc.line.index &&
      !MATCHING_BRACKETS[at(flat, scan).unit.char]
    ) {
      scan++;
    }
    if (scan >= flat.length || at(flat, scan).lineIndex !== loc.line.index) {
      return null;
    }
    idx = scan;
  }

  const startChar = at(flat, idx).unit.char;
  const spec = MATCHING_BRACKETS[startChar];
  if (!spec) return null;

  let depth = 0;
  for (let i = idx; i >= 0 && i < flat.length; i += spec.dir) {
    const ch = at(flat, i).unit.char;
    if (ch === startChar) depth++;
    else if (ch === spec.pair) {
      depth--;
      if (depth === 0) {
        return {
          pos: at(flat, i).unit.from,
          lineIndex: at(flat, i).lineIndex,
          inclusive: true,
        };
      }
    }
  }
  return null;
}

function resolveTextObject(
  lines: readonly LineInfo[],
  loc: CursorLocation,
  modifier: "i" | "a",
  key: string,
): { from: number; to: number } | null {
  const { line, col } = loc;
  const units = line.units;

  // Word text objects: iw, aw, iW, aW
  if (key === "w" || key === "W") {
    if (!units.length) return null;
    const bigWord = key === "W";
    const safeCol = Math.min(col, units.length - 1);
    const cls = classifyChar(at(units, safeCol), bigWord);
    let start = safeCol;
    let end = safeCol;
    while (start > 0 && classifyChar(at(units, start - 1), bigWord) === cls) {
      start--;
    }
    while (
      end < units.length - 1 &&
      classifyChar(at(units, end + 1), bigWord) === cls
    ) {
      end++;
    }
    if (modifier === "a" && cls !== "space") {
      // Include trailing whitespace if present, otherwise leading whitespace
      if (
        end < units.length - 1 &&
        classifyChar(at(units, end + 1), bigWord) === "space"
      ) {
        while (
          end < units.length - 1 &&
          classifyChar(at(units, end + 1), bigWord) === "space"
        ) {
          end++;
        }
      } else {
        while (
          start > 0 &&
          classifyChar(at(units, start - 1), bigWord) === "space"
        ) {
          start--;
        }
      }
    }
    return { from: at(units, start).from, to: at(units, end).to };
  }

  // Quote text objects: i", a", i', a', i`, a`
  if (key === '"' || key === "'" || key === "`") {
    if (!units.length) return null;
    const quoteCols: number[] = [];
    for (let i = 0; i < units.length; i++) {
      if (!at(units, i).isAtom && at(units, i).char === key) quoteCols.push(i);
    }
    if (quoteCols.length < 2) return null;
    // Find pair enclosing col, or the next pair on the line
    let open = -1;
    let close = -1;
    for (let i = 0; i + 1 < quoteCols.length; i += 2) {
      const q1 = at(quoteCols, i);
      const q2 = at(quoteCols, i + 1);
      if (col >= q1 && col <= q2) {
        open = q1;
        close = q2;
        break;
      }
      if (open < 0 && q1 >= col) {
        open = q1;
        close = q2;
        break;
      }
    }
    if (open < 0 || close < 0) return null;
    if (modifier === "a") {
      return { from: at(units, open).from, to: at(units, close).to };
    }
    if (open + 1 >= close) {
      return { from: at(units, open).to, to: at(units, close).from };
    }
    return { from: at(units, open + 1).from, to: at(units, close - 1).to };
  }

  // Delimited bracket pairs across the document
  const PAIRS: Readonly<Record<string, [string, string]>> = {
    "(": ["(", ")"],
    ")": ["(", ")"],
    b: ["(", ")"],
    "[": ["[", "]"],
    "]": ["[", "]"],
    "{": ["{", "}"],
    "}": ["{", "}"],
    B: ["{", "}"],
  };
  const pair = PAIRS[key];
  if (!pair) return null;

  const [openChar, closeChar] = pair;
  const flat = flattenUnits(lines);
  if (!flat.length) return null;
  const idx = findFlatIndex(flat, line.index, col);
  if (line.units.length === 0 && at(flat, idx).lineIndex > line.index) {
    return null;
  }
  const cursorOnIdx =
    line.units.length > 0 && at(flat, idx).lineIndex === line.index;

  // Find enclosing open delimiter searching backward
  let openIdx = -1;
  let depth = 0;
  for (let i = idx; i >= 0; i--) {
    const ch = at(flat, i).unit.char;
    if (ch === closeChar && !(cursorOnIdx && i === idx)) depth++;
    else if (ch === openChar) {
      if (depth === 0) {
        openIdx = i;
        break;
      }
      depth--;
    }
  }
  if (openIdx < 0) return null;

  // Find matching close delimiter searching forward from openIdx
  let closeIdx = -1;
  depth = 0;
  for (let i = openIdx; i < flat.length; i++) {
    const ch = at(flat, i).unit.char;
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) {
        closeIdx = i;
        break;
      }
    }
  }
  if (closeIdx < 0) return null;

  if (modifier === "a") {
    return {
      from: at(flat, openIdx).unit.from,
      to: at(flat, closeIdx).unit.to,
    };
  }
  return { from: at(flat, openIdx).unit.to, to: at(flat, closeIdx).unit.from };
}

// ---------------------------------------------------------------------------
// Transaction Helpers
// ---------------------------------------------------------------------------

function dispatchPatch(
  view: EditorView,
  tr: Transaction,
  patch: Partial<VimPluginState>,
  addToHistory = true,
): void {
  const meta: VimMeta = { type: "patch", patch };
  tr.setMeta(composerVimPluginKey, meta);
  if (!addToHistory) tr.setMeta("addToHistory", false);
  view.dispatch(tr.scrollIntoView());
}

function selectVisualRange(
  doc: EditorNode,
  lines: readonly LineInfo[],
  mode: "visual" | "visual-line",
  anchorPos: number,
  headPos: number,
): TextSelection {
  if (mode === "visual-line") {
    const anchorLoc = locatePos(lines, anchorPos, true);
    const headLoc = locatePos(lines, headPos, true);
    if (anchorLoc && headLoc) {
      if (headLoc.line.index >= anchorLoc.line.index) {
        return TextSelection.create(doc, anchorLoc.line.from, headLoc.line.to);
      }
      return TextSelection.create(doc, anchorLoc.line.to, headLoc.line.from);
    }
  }

  const anchorLoc = locatePos(lines, anchorPos, true);
  const headLoc = locatePos(lines, headPos, true);
  if (!anchorLoc || !headLoc) {
    return TextSelection.create(doc, anchorPos, headPos);
  }
  const anchorUnit = anchorLoc.line.units[anchorLoc.col];
  const headUnit = headLoc.line.units[headLoc.col];
  if (headPos >= anchorPos) {
    const from = anchorUnit ? anchorUnit.from : anchorLoc.line.from;
    const to = headUnit ? headUnit.to : headLoc.line.to;
    return TextSelection.create(doc, from, to);
  }
  const from = anchorUnit ? anchorUnit.to : anchorLoc.line.to;
  const to = headUnit ? headUnit.from : headLoc.line.from;
  return TextSelection.create(doc, from, to);
}

function buildLinewiseRegister(
  doc: EditorNode,
  lines: readonly LineInfo[],
  startIdx: number,
  endIdx: number,
): VimRegister {
  const slice = lines.slice(startIdx, endIdx + 1);
  return {
    text: slice.map(lineText).join("\n"),
    linewise: true,
    lineFragments: slice.map((l) => doc.slice(l.from, l.to).content),
  };
}

function deleteLineRange(
  view: EditorView,
  lines: readonly LineInfo[],
  startIdx: number,
  endIdx: number,
  enterInsert: boolean,
): void {
  const clampedStart = Math.max(0, startIdx);
  const clampedEnd = Math.min(lines.length - 1, endIdx);
  const first = at(lines, clampedStart);
  const last = at(lines, clampedEnd);

  const register = buildLinewiseRegister(
    view.state.doc,
    lines,
    clampedStart,
    clampedEnd,
  );

  const tr = closeHistory(view.state.tr);

  if (enterInsert) {
    // `cc` / `S` / linewise `c`: keep a single empty line and enter insert mode
    tr.delete(first.from, last.to);
    tr.setSelection(TextSelection.create(tr.doc, first.from));
    dispatchPatch(
      view,
      tr,
      clearPending({
        mode: "insert",
        visualAnchor: null,
        desiredCol: null,
        register,
      }),
    );
    return;
  }

  // `dd` / linewise `d`: remove the line(s) completely when other lines remain
  if (clampedStart === 0 && clampedEnd === lines.length - 1) {
    tr.delete(first.from, last.to);
    tr.setSelection(TextSelection.create(tr.doc, first.from));
  } else if (last.sepAfter) {
    // Same textblock continues after `last`: delete through its trailing separator
    tr.delete(first.from, last.sepAfter.to);
    const nextLines = extractLines(tr.doc);
    const targetLine = nextLines[Math.min(clampedStart, nextLines.length - 1)];
    if (targetLine) {
      const col = firstNonBlankCol(targetLine);
      tr.setSelection(TextSelection.create(tr.doc, unitPos(targetLine, col)));
    }
  } else if (first.sepBefore) {
    // Same textblock precedes `first`: delete from its leading separator
    tr.delete(first.sepBefore.from, last.to);
    const nextLines = extractLines(tr.doc);
    const targetLine = nextLines[Math.max(0, clampedStart - 1)];
    if (targetLine) {
      const col = firstNonBlankCol(targetLine);
      tr.setSelection(TextSelection.create(tr.doc, unitPos(targetLine, col)));
    }
  } else {
    // Separate block nodes (e.g. paragraphs)
    const blockFrom = first.blockPos;
    const blockTo = last.blockPos + last.blockNode.nodeSize;
    tr.delete(blockFrom, blockTo);
    const nextLines = extractLines(tr.doc);
    const targetLine =
      nextLines[Math.min(clampedStart, Math.max(0, nextLines.length - 1))];
    if (targetLine) {
      const col = firstNonBlankCol(targetLine);
      tr.setSelection(TextSelection.create(tr.doc, unitPos(targetLine, col)));
    }
  }

  dispatchPatch(
    view,
    tr,
    clearPending({
      mode: "normal",
      visualAnchor: null,
      desiredCol: null,
      register,
    }),
  );
}

function openNewLine(view: EditorView, below: boolean): void {
  const lines = extractLines(view.state.doc);
  const loc = locatePos(lines, view.state.selection.head, true);
  if (!loc) return;

  const { line } = loc;
  const tr = closeHistory(view.state.tr);
  const isCode = line.blockNode.type.spec.code;

  if (isCode) {
    if (below) {
      tr.insertText("\n", line.to);
      tr.setSelection(TextSelection.create(tr.doc, line.to + 1));
    } else {
      tr.insertText("\n", line.from);
      tr.setSelection(TextSelection.create(tr.doc, line.from));
    }
  } else if (below) {
    if (line.sepAfter) {
      const hardBreak = view.state.schema.nodes.hard_break;
      if (hardBreak && line.sepAfter.to - line.sepAfter.from === 1) {
        tr.insert(line.to, hardBreak.create());
        tr.setSelection(TextSelection.create(tr.doc, line.to + 1));
      } else {
        tr.insertText("\n", line.to);
        tr.setSelection(TextSelection.create(tr.doc, line.to + 1));
      }
    } else {
      const afterBlock = line.blockPos + line.blockNode.nodeSize;
      const paragraph = view.state.schema.nodes.paragraph;
      if (paragraph) {
        tr.insert(afterBlock, paragraph.create());
        tr.setSelection(TextSelection.create(tr.doc, afterBlock + 1));
      } else {
        tr.split(line.to);
      }
    }
  } else if (line.sepBefore) {
    const hardBreak = view.state.schema.nodes.hard_break;
    if (hardBreak && line.sepBefore.to - line.sepBefore.from === 1) {
      tr.insert(line.from, hardBreak.create());
      tr.setSelection(TextSelection.create(tr.doc, line.from));
    } else {
      tr.insertText("\n", line.from);
      tr.setSelection(TextSelection.create(tr.doc, line.from));
    }
  } else {
    const paragraph = view.state.schema.nodes.paragraph;
    if (paragraph) {
      tr.insert(line.blockPos, paragraph.create());
      tr.setSelection(TextSelection.create(tr.doc, line.blockPos + 1));
    } else {
      tr.split(line.from);
    }
  }

  dispatchPatch(
    view,
    tr,
    clearPending({
      mode: "insert",
      visualAnchor: null,
      desiredCol: null,
    }),
  );
}

function putRegister(
  view: EditorView,
  register: VimRegister,
  before: boolean,
): void {
  const hasContent = register.linewise
    ? Boolean(register.lineFragments?.length || register.text)
    : Boolean((register.slice && register.slice.size > 0) || register.text);
  if (!hasContent) return;
  const lines = extractLines(view.state.doc);
  const loc = locatePos(lines, view.state.selection.head, true);
  if (!loc) return;

  const { line, col } = loc;
  const tr = closeHistory(view.state.tr);

  if (register.linewise) {
    const isCode = line.blockNode.type.spec.code;
    const pasteLines = register.text.split("\n");
    const fragments = register.lineFragments;
    if (isCode) {
      if (before) {
        tr.insertText(`${register.text}\n`, line.from);
        const nextLines = extractLines(tr.doc);
        const target = nextLines[line.index];
        if (target) {
          tr.setSelection(
            TextSelection.create(
              tr.doc,
              unitPos(target, firstNonBlankCol(target)),
            ),
          );
        }
      } else {
        tr.insertText(`\n${register.text}`, line.to);
        const nextLines = extractLines(tr.doc);
        const target = nextLines[line.index + 1];
        if (target) {
          tr.setSelection(
            TextSelection.create(
              tr.doc,
              unitPos(target, firstNonBlankCol(target)),
            ),
          );
        }
      }
    } else if (!before && line.sepAfter && view.state.schema.nodes.hard_break) {
      const hardBreak = view.state.schema.nodes.hard_break;
      const inserted: EditorNode[] = [];
      if (fragments?.length) {
        for (const frag of fragments) {
          inserted.push(hardBreak.create());
          frag.forEach((child) => {
            inserted.push(child);
          });
        }
      } else {
        for (const text of pasteLines) {
          inserted.push(hardBreak.create());
          if (text) inserted.push(view.state.schema.text(text));
        }
      }
      tr.insert(line.to, inserted);
      const nextLines = extractLines(tr.doc);
      const target = nextLines[line.index + 1];
      if (target) {
        tr.setSelection(
          TextSelection.create(
            tr.doc,
            unitPos(target, firstNonBlankCol(target)),
          ),
        );
      }
    } else if (before && line.sepBefore && view.state.schema.nodes.hard_break) {
      const hardBreak = view.state.schema.nodes.hard_break;
      const inserted: EditorNode[] = [];
      if (fragments?.length) {
        for (const frag of fragments) {
          frag.forEach((child) => {
            inserted.push(child);
          });
          inserted.push(hardBreak.create());
        }
      } else {
        for (const text of pasteLines) {
          if (text) inserted.push(view.state.schema.text(text));
          inserted.push(hardBreak.create());
        }
      }
      tr.insert(line.from, inserted);
      const nextLines = extractLines(tr.doc);
      const target = nextLines[line.index];
      if (target) {
        tr.setSelection(
          TextSelection.create(
            tr.doc,
            unitPos(target, firstNonBlankCol(target)),
          ),
        );
      }
    } else {
      const paragraph = view.state.schema.nodes.paragraph;
      if (paragraph) {
        const nodes = fragments?.length
          ? fragments.map((frag, idx) => {
              const created = paragraph.createAndFill(null, frag);
              if (created) return created;
              const fallback = pasteLines[idx] ?? "";
              return fallback
                ? paragraph.create(null, view.state.schema.text(fallback))
                : paragraph.create();
            })
          : pasteLines.map((text) =>
              text
                ? paragraph.create(null, view.state.schema.text(text))
                : paragraph.create(),
            );
        const insertAt = before
          ? line.blockPos
          : line.blockPos + line.blockNode.nodeSize;
        tr.insert(insertAt, nodes);
        const nextLines = extractLines(tr.doc);
        const targetIndex = before ? line.index : line.index + 1;
        const target = nextLines[targetIndex];
        if (target) {
          tr.setSelection(
            TextSelection.create(
              tr.doc,
              unitPos(target, firstNonBlankCol(target)),
            ),
          );
        }
      }
    }
    dispatchPatch(view, tr, clearPending({ desiredCol: null }));
    return;
  }

  const unit = line.units[col];
  const insertAt = before
    ? unit
      ? unit.from
      : line.from
    : unit
      ? unit.to
      : line.to;
  if (register.slice && register.slice.size > 0) {
    tr.replace(insertAt, insertAt, register.slice);
    const afterInsert = tr.mapping.map(insertAt, 1);
    const endPos = afterInsert > insertAt ? afterInsert - 1 : insertAt;
    tr.setSelection(
      TextSelection.create(tr.doc, clampNormalPos(tr.doc, endPos)),
    );
  } else {
    tr.insertText(register.text, insertAt);
    const endPos = Math.max(insertAt, insertAt + register.text.length - 1);
    tr.setSelection(
      TextSelection.create(tr.doc, clampNormalPos(tr.doc, endPos)),
    );
  }
  dispatchPatch(view, tr, clearPending({ desiredCol: null }));
}

function applyCharwiseOperator(
  view: EditorView,
  operator: VimOperator,
  from: number,
  to: number,
): void {
  const start = Math.min(from, to);
  const end = Math.max(from, to);
  const yanked = view.state.doc.textBetween(start, end, "\n", "\uFFFC");
  const slice = start < end ? view.state.doc.slice(start, end) : null;
  const register: VimRegister = { text: yanked, linewise: false, slice };

  if (operator === "y") {
    const tr = view.state.tr.setSelection(
      TextSelection.create(
        view.state.doc,
        clampNormalPos(view.state.doc, start),
      ),
    );
    dispatchPatch(
      view,
      tr,
      clearPending({
        mode: "normal",
        visualAnchor: null,
        desiredCol: null,
        register,
      }),
      false,
    );
    return;
  }

  const tr = closeHistory(view.state.tr);
  if (end > start) tr.delete(start, end);
  const nextMode: VimMode = operator === "c" ? "insert" : "normal";
  const nextPos =
    nextMode === "normal"
      ? clampNormalPos(tr.doc, start)
      : Math.min(start, tr.doc.content.size);
  tr.setSelection(TextSelection.create(tr.doc, nextPos));
  dispatchPatch(
    view,
    tr,
    clearPending({
      mode: nextMode,
      visualAnchor: null,
      desiredCol: null,
      register,
    }),
  );
}

// ---------------------------------------------------------------------------
// Core Motion Dispatcher
// ---------------------------------------------------------------------------

function resolveMotion(
  lines: readonly LineInfo[],
  loc: CursorLocation,
  key: string,
  count: number,
  explicitCount: boolean,
  desiredCol: number | null,
  operator: VimOperator | null,
  lastFind: FindCommand | null,
): MotionResult | null {
  const forOperator = operator !== null;
  const { line, col } = loc;

  switch (key) {
    case "h":
    case "ArrowLeft": {
      const targetCol = Math.max(0, col - count);
      return {
        pos: unitPos(line, targetCol),
        lineIndex: line.index,
      };
    }
    case "l":
    case "ArrowRight": {
      if (!line.units.length) return { pos: line.from, lineIndex: line.index };
      const maxCol = forOperator ? line.units.length : line.units.length - 1;
      const targetCol = Math.min(maxCol, col + count);
      return {
        pos: unitPos(line, targetCol),
        lineIndex: line.index,
      };
    }
    case "j":
    case "ArrowDown": {
      const targetIdx = Math.min(lines.length - 1, line.index + count);
      const targetLine = at(lines, targetIdx);
      const preferred = desiredCol ?? col;
      const maxCol = Math.max(0, targetLine.units.length - 1);
      const targetCol = Math.min(preferred, maxCol);
      return {
        pos: unitPos(targetLine, targetCol),
        lineIndex: targetIdx,
        linewise: true,
        keepDesiredCol: true,
      };
    }
    case "k":
    case "ArrowUp": {
      const targetIdx = Math.max(0, line.index - count);
      const targetLine = at(lines, targetIdx);
      const preferred = desiredCol ?? col;
      const maxCol = Math.max(0, targetLine.units.length - 1);
      const targetCol = Math.min(preferred, maxCol);
      return {
        pos: unitPos(targetLine, targetCol),
        lineIndex: targetIdx,
        linewise: true,
        keepDesiredCol: true,
      };
    }
    case "Enter": {
      const targetIdx = Math.min(lines.length - 1, line.index + count);
      const targetLine = at(lines, targetIdx);
      return {
        pos: unitPos(targetLine, firstNonBlankCol(targetLine)),
        lineIndex: targetIdx,
        linewise: true,
      };
    }
    case "0": {
      return { pos: line.from, lineIndex: line.index };
    }
    case "^": {
      return {
        pos: unitPos(line, firstNonBlankCol(line)),
        lineIndex: line.index,
      };
    }
    case "$": {
      const targetIdx = Math.min(lines.length - 1, line.index + count - 1);
      const targetLine = at(lines, targetIdx);
      if (!targetLine.units.length) {
        return { pos: targetLine.from, lineIndex: targetIdx, inclusive: true };
      }
      return {
        pos: at(targetLine.units, targetLine.units.length - 1).from,
        lineIndex: targetIdx,
        inclusive: true,
      };
    }
    case "w":
      return moveWordForward(lines, loc, count, false, operator);
    case "W":
      return moveWordForward(lines, loc, count, true, operator);
    case "b":
      return moveWordBackward(lines, loc, count, false);
    case "B":
      return moveWordBackward(lines, loc, count, true);
    case "e":
      return moveWordEnd(lines, loc, count, false);
    case "E":
      return moveWordEnd(lines, loc, count, true);
    case "G": {
      const targetIdx = explicitCount
        ? Math.max(0, Math.min(lines.length - 1, count - 1))
        : lines.length - 1;
      const targetLine = at(lines, targetIdx);
      return {
        pos: unitPos(targetLine, firstNonBlankCol(targetLine)),
        lineIndex: targetIdx,
        linewise: true,
      };
    }
    case "%":
      return findMatchingBracket(lines, loc);
    case ";":
    case ",": {
      if (!lastFind) return null;
      const reverseKind: Record<FindKind, FindKind> = {
        f: "F",
        F: "f",
        t: "T",
        T: "t",
      };
      const kind = key === ";" ? lastFind.kind : reverseKind[lastFind.kind];
      return findCharOnLine(loc, kind, lastFind.char, count, true);
    }
    default:
      return null;
  }
}

function executeMotion(
  view: EditorView,
  pluginState: VimPluginState,
  lines: readonly LineInfo[],
  loc: CursorLocation,
  result: MotionResult,
  extraPatch: Partial<VimPluginState> = {},
): void {
  const { mode, operator, visualAnchor, desiredCol } = pluginState;

  if (operator) {
    if (result.linewise) {
      const startIdx = Math.min(loc.line.index, result.lineIndex);
      const endIdx = Math.max(loc.line.index, result.lineIndex);
      if (operator === "y") {
        dispatchPatch(
          view,
          view.state.tr,
          clearPending({
            ...extraPatch,
            register: buildLinewiseRegister(
              view.state.doc,
              lines,
              startIdx,
              endIdx,
            ),
          }),
          false,
        );
        return;
      }
      deleteLineRange(view, lines, startIdx, endIdx, operator === "c");
      return;
    }

    const curPos = unitPos(loc.line, loc.col);
    const from = Math.min(curPos, result.pos);
    let to = Math.max(curPos, result.pos);
    if (result.inclusive) {
      const targetLoc = locatePos(lines, to, true);
      const targetUnit = targetLoc?.line.units[targetLoc.col];
      if (targetUnit && targetUnit.from === to) {
        to = targetUnit.to;
      }
    }
    applyCharwiseOperator(view, operator, from, to);
    return;
  }

  const nextDesiredCol = result.keepDesiredCol ? (desiredCol ?? loc.col) : null;

  if (mode === "visual" || mode === "visual-line") {
    const anchor = visualAnchor ?? unitPos(loc.line, loc.col);
    const sel = selectVisualRange(
      view.state.doc,
      lines,
      mode,
      anchor,
      result.pos,
    );
    dispatchPatch(
      view,
      view.state.tr.setSelection(sel),
      clearPending({ ...extraPatch, desiredCol: nextDesiredCol }),
      false,
    );
    return;
  }

  const nextPos = clampNormalPos(view.state.doc, result.pos);
  dispatchPatch(
    view,
    view.state.tr.setSelection(TextSelection.create(view.state.doc, nextPos)),
    clearPending({ ...extraPatch, desiredCol: nextDesiredCol }),
    false,
  );
}

// ---------------------------------------------------------------------------
// ProseMirror Plugin Factory
// ---------------------------------------------------------------------------

export type ComposerVimController = Readonly<{
  plugin: Plugin<VimPluginState>;
  handleKeyDown: (view: EditorView, event: KeyboardEvent) => boolean;
}>;

export function createComposerVimPlugin(
  options: ComposerVimOptions,
): ComposerVimController {
  let lastNotified: VimState | null = null;

  const notify = (state: VimPluginState) => {
    const next = toPublicState(state);
    if (samePublicState(lastNotified, next)) return;
    lastNotified = next;
    options.onStateChange?.(next);
  };

  const plugin = new Plugin<VimPluginState>({
    key: composerVimPluginKey,
    state: {
      init() {
        return initialPluginState(options.isEnabled());
      },
      apply(tr, prev, oldState, newState) {
        const meta = tr.getMeta(composerVimPluginKey) as VimMeta | undefined;
        let next = prev;

        if (meta) {
          if (meta.type === "set-enabled") {
            next = meta.enabled
              ? { ...initialPluginState(true), register: prev.register }
              : { ...initialPluginState(false), register: prev.register };
          } else if (meta.type === "set-mode") {
            next = {
              ...prev,
              ...clearPending({
                mode: meta.mode,
                visualAnchor:
                  meta.mode === "visual" || meta.mode === "visual-line"
                    ? newState.selection.head
                    : null,
                desiredCol: null,
              }),
            };
          } else if (meta.type === "patch") {
            next = { ...prev, ...meta.patch };
          }
        } else if (
          prev.enabled &&
          tr.docChanged &&
          !tr.getMeta("history$") &&
          oldState.doc.textContent.length > 0 &&
          newState.doc.textContent.length === 0 &&
          prev.mode !== "insert"
        ) {
          // Draft was cleared externally (e.g. after sending): return to insert mode
          next = {
            ...prev,
            ...clearPending({
              mode: "insert",
              visualAnchor: null,
              desiredCol: null,
            }),
          };
        }

        return next;
      },
    },
    view() {
      return {
        update(view) {
          const pluginState = composerVimPluginKey.getState(view.state);
          if (pluginState) notify(pluginState);
        },
        destroy() {
          if (lastNotified !== null) {
            lastNotified = null;
            options.onStateChange?.(null);
          }
        },
      };
    },
    props: {
      decorations(state) {
        const pluginState = composerVimPluginKey.getState(state);
        if (!pluginState?.enabled || pluginState.mode === "insert") {
          return DecorationSet.empty;
        }

        const lines = extractLines(state.doc);
        const head =
          pluginState.mode === "visual" &&
          state.selection.head > state.selection.anchor
            ? Math.max(state.selection.anchor, state.selection.head - 1)
            : state.selection.head;
        const loc = locatePos(lines, head, true);
        if (!loc) return DecorationSet.empty;

        const unit = loc.line.units[loc.col];
        if (!unit) {
          const widget = Decoration.widget(
            loc.line.from,
            () => {
              const span = document.createElement("span");
              span.className = `${options.cursorClass} ${options.cursorEolClass}`;
              span.setAttribute("aria-hidden", "true");
              span.textContent = "\u00A0";
              return span;
            },
            { side: 1, key: "vim-eol-cursor" },
          );
          return DecorationSet.create(state.doc, [widget]);
        }

        if (unit.isAtom) {
          return DecorationSet.create(state.doc, [
            Decoration.node(unit.from, unit.to, {
              class: options.cursorClass,
            }),
          ]);
        }

        return DecorationSet.create(state.doc, [
          Decoration.inline(unit.from, unit.to, {
            class: options.cursorClass,
          }),
        ]);
      },
    },
  });

  const handleKeyDown = (view: EditorView, event: KeyboardEvent): boolean => {
    const pluginState = composerVimPluginKey.getState(view.state);
    if (!pluginState?.enabled) return false;
    if (!options.isEditable()) return false;
    if (view.composing || event.isComposing || event.keyCode === 229) {
      return false;
    }

    const { key } = event;

    // Ignore bare modifier presses
    if (
      key === "Shift" ||
      key === "Control" ||
      key === "Alt" ||
      key === "Meta" ||
      key === "CapsLock"
    ) {
      return false;
    }

    // ---- INSERT MODE ----
    if (pluginState.mode === "insert") {
      if (
        key === "Escape" &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey
      ) {
        // Let open suggestion popups (@mention, /slash, :emoji:) dismiss first
        if (options.isPopupOpen()) return false;

        const lines = extractLines(view.state.doc);
        const loc = locatePos(lines, view.state.selection.head, false);
        let nextPos = view.state.selection.head;
        if (loc && loc.col > 0 && loc.line.units.length > 0) {
          nextPos = at(loc.line.units, loc.col - 1).from;
        } else if (loc) {
          nextPos = unitPos(loc.line, 0);
        }

        const tr = closeHistory(view.state.tr).setSelection(
          TextSelection.create(view.state.doc, nextPos),
        );
        dispatchPatch(
          view,
          tr,
          clearPending({
            mode: "normal",
            visualAnchor: null,
            desiredCol: null,
          }),
          false,
        );
        event.stopPropagation();
        return true;
      }
      return false;
    }

    // ---- NORMAL & VISUAL MODES ----

    // Never hijack Meta or Alt chords (⌘K, ⌘Enter, ⌘,, Buzz recovery chords, etc.)
    if (event.metaKey || event.altKey) return false;

    // Ctrl-r = redo; let all other Ctrl chords pass through (e.g. Ctrl+C/V/A/Enter on Linux/Windows)
    if (event.ctrlKey) {
      if (
        !event.shiftKey &&
        key.toLowerCase() === "r" &&
        pluginState.mode === "normal"
      ) {
        const count = Math.max(1, Number.parseInt(pluginState.count, 10) || 1);
        const dispatchHistory = (tr: Transaction) => {
          tr.setMeta(composerVimPluginKey, {
            type: "patch",
            patch: {},
          } satisfies VimMeta);
          view.dispatch(tr);
        };
        for (let i = 0; i < count; i++) {
          if (!redo(view.state, dispatchHistory)) break;
        }
        const clamped = clampNormalPos(
          view.state.doc,
          view.state.selection.head,
        );
        if (clamped !== view.state.selection.head) {
          dispatchPatch(
            view,
            view.state.tr.setSelection(
              TextSelection.create(view.state.doc, clamped),
            ),
            clearPending(),
            false,
          );
        } else if (pendingDisplay(pluginState)) {
          dispatchPatch(view, view.state.tr, clearPending(), false);
        }
        return true;
      }
      return false;
    }

    // Tab moves focus out of the composer cleanly
    if (key === "Tab") return false;

    // Escape in Normal or Visual mode
    if (key === "Escape") {
      if (options.isPopupOpen()) return false;

      if (pluginState.mode === "visual" || pluginState.mode === "visual-line") {
        const activeHead =
          pluginState.mode === "visual" &&
          view.state.selection.head > view.state.selection.anchor
            ? Math.max(
                view.state.selection.anchor,
                view.state.selection.head - 1,
              )
            : view.state.selection.head;
        const clamped = clampNormalPos(view.state.doc, activeHead);
        dispatchPatch(
          view,
          view.state.tr.setSelection(
            TextSelection.create(view.state.doc, clamped),
          ),
          clearPending({
            mode: "normal",
            visualAnchor: null,
            desiredCol: null,
          }),
          false,
        );
        event.stopPropagation();
        return true;
      }

      if (pendingDisplay(pluginState)) {
        dispatchPatch(view, view.state.tr, clearPending(), false);
        event.stopPropagation();
        return true;
      }

      // Clean Normal mode: let Escape propagate (e.g. cancel message edit or yield to external plugin)
      return false;
    }

    const lines = extractLines(view.state.doc);
    const rawHead =
      pluginState.mode === "visual" &&
      view.state.selection.head > view.state.selection.anchor
        ? Math.max(view.state.selection.anchor, view.state.selection.head - 1)
        : view.state.selection.head;
    const loc = locatePos(lines, rawHead, true);
    if (!loc) return true;

    const opCount = Number.parseInt(pluginState.count, 10) || 1;
    const motCount = Number.parseInt(pluginState.motionCount, 10) || 1;
    const totalCount = opCount * motCount;
    const explicitCount =
      pluginState.count !== "" || pluginState.motionCount !== "";

    // ---- AWAITING SECOND KEY (g, i, a, f, F, t, T, r) ----
    if (pluginState.awaiting) {
      const awaiting = pluginState.awaiting;

      if (awaiting === "g") {
        if (key === "g") {
          const targetIdx = explicitCount
            ? Math.max(0, Math.min(lines.length - 1, totalCount - 1))
            : 0;
          const targetLine = at(lines, targetIdx);
          executeMotion(view, pluginState, lines, loc, {
            pos: unitPos(targetLine, firstNonBlankCol(targetLine)),
            lineIndex: targetIdx,
            linewise: true,
          });
          return true;
        }
        dispatchPatch(view, view.state.tr, clearPending(), false);
        return true;
      }

      if (awaiting === "r") {
        if ([...graphemes.segment(key)].length === 1) {
          const unit = loc.line.units[loc.col];
          if (unit) {
            const tr = closeHistory(view.state.tr);
            const marks = unit.isAtom
              ? undefined
              : view.state.doc.nodeAt(unit.from)?.marks;
            tr.replaceWith(
              unit.from,
              unit.to,
              view.state.schema.text(key, marks),
            );
            tr.setSelection(TextSelection.create(tr.doc, unit.from));
            dispatchPatch(view, tr, clearPending());
            return true;
          }
        }
        dispatchPatch(view, view.state.tr, clearPending(), false);
        return true;
      }

      if (
        awaiting === "f" ||
        awaiting === "F" ||
        awaiting === "t" ||
        awaiting === "T"
      ) {
        if (key.length === 1) {
          const result = findCharOnLine(loc, awaiting, key, totalCount);
          const lastFind: FindCommand = { kind: awaiting, char: key };
          if (result) {
            executeMotion(view, pluginState, lines, loc, result, {
              lastFind,
            });
          } else {
            dispatchPatch(
              view,
              view.state.tr,
              clearPending({ lastFind }),
              false,
            );
          }
          return true;
        }
        dispatchPatch(view, view.state.tr, clearPending(), false);
        return true;
      }

      if (awaiting === "i" || awaiting === "a") {
        const range = resolveTextObject(lines, loc, awaiting, key);
        if (!range) {
          dispatchPatch(view, view.state.tr, clearPending(), false);
          return true;
        }
        if (pluginState.operator) {
          applyCharwiseOperator(
            view,
            pluginState.operator,
            range.from,
            range.to,
          );
          return true;
        }
        if (
          pluginState.mode === "visual" ||
          pluginState.mode === "visual-line"
        ) {
          const tr = view.state.tr.setSelection(
            TextSelection.create(view.state.doc, range.from, range.to),
          );
          dispatchPatch(
            view,
            tr,
            clearPending({
              mode: "visual",
              visualAnchor: range.from,
              desiredCol: null,
            }),
            false,
          );
          return true;
        }
        dispatchPatch(view, view.state.tr, clearPending(), false);
        return true;
      }
    }

    // ---- COUNT ACCUMULATION ----
    if (
      /^[1-9]$/.test(key) ||
      (key === "0" &&
        (pluginState.operator
          ? pluginState.motionCount !== ""
          : pluginState.count !== ""))
    ) {
      if (pluginState.operator) {
        dispatchPatch(
          view,
          view.state.tr,
          { motionCount: `${pluginState.motionCount}${key}` },
          false,
        );
      } else {
        dispatchPatch(
          view,
          view.state.tr,
          { count: `${pluginState.count}${key}` },
          false,
        );
      }
      return true;
    }

    // ---- DOUBLED OPERATOR (dd, cc, yy) ----
    if (pluginState.operator && key === pluginState.operator) {
      const endIdx = Math.min(
        lines.length - 1,
        loc.line.index + totalCount - 1,
      );
      if (pluginState.operator === "y") {
        dispatchPatch(
          view,
          view.state.tr,
          clearPending({
            register: buildLinewiseRegister(
              view.state.doc,
              lines,
              loc.line.index,
              endIdx,
            ),
          }),
          false,
        );
        return true;
      }
      deleteLineRange(
        view,
        lines,
        loc.line.index,
        endIdx,
        pluginState.operator === "c",
      );
      return true;
    }

    // ---- TEXT OBJECT PREFIXES (i/a in operator-pending or visual) ----
    if (
      (key === "i" || key === "a") &&
      (pluginState.operator ||
        pluginState.mode === "visual" ||
        pluginState.mode === "visual-line")
    ) {
      dispatchPatch(view, view.state.tr, { awaiting: key }, false);
      return true;
    }

    // ---- TWO-KEY MOTION PREFIXES ----
    if (
      key === "g" ||
      key === "f" ||
      key === "F" ||
      key === "t" ||
      key === "T"
    ) {
      dispatchPatch(view, view.state.tr, { awaiting: key }, false);
      return true;
    }

    // ---- MOTIONS ----
    const motionResult = resolveMotion(
      lines,
      loc,
      key,
      totalCount,
      explicitCount,
      pluginState.desiredCol,
      pluginState.operator,
      pluginState.lastFind,
    );
    if (motionResult) {
      executeMotion(view, pluginState, lines, loc, motionResult);
      return true;
    }

    // ---- VISUAL MODE OPERATORS & TOGGLES ----
    if (pluginState.mode === "visual" || pluginState.mode === "visual-line") {
      if (key === "v" || key === "V") {
        const requested: VimMode = key === "v" ? "visual" : "visual-line";
        if (pluginState.mode === requested) {
          const clamped = clampNormalPos(view.state.doc, rawHead);
          dispatchPatch(
            view,
            view.state.tr.setSelection(
              TextSelection.create(view.state.doc, clamped),
            ),
            clearPending({ mode: "normal", visualAnchor: null }),
            false,
          );
        } else {
          const anchor = pluginState.visualAnchor ?? unitPos(loc.line, loc.col);
          const sel = selectVisualRange(
            view.state.doc,
            lines,
            requested,
            anchor,
            unitPos(loc.line, loc.col),
          );
          dispatchPatch(
            view,
            view.state.tr.setSelection(sel),
            clearPending({ mode: requested }),
            false,
          );
        }
        return true;
      }

      if (key === "o") {
        const anchor = pluginState.visualAnchor ?? unitPos(loc.line, loc.col);
        const cur = unitPos(loc.line, loc.col);
        const sel = selectVisualRange(
          view.state.doc,
          lines,
          pluginState.mode,
          cur,
          anchor,
        );
        dispatchPatch(
          view,
          view.state.tr.setSelection(sel),
          clearPending({ visualAnchor: cur }),
          false,
        );
        return true;
      }

      if (
        key === "d" ||
        key === "x" ||
        key === "c" ||
        key === "s" ||
        key === "y"
      ) {
        const op: VimOperator =
          key === "y" ? "y" : key === "c" || key === "s" ? "c" : "d";
        if (pluginState.mode === "visual-line") {
          const anchorLoc = locatePos(
            lines,
            pluginState.visualAnchor ?? view.state.selection.anchor,
            true,
          );
          if (anchorLoc) {
            const startIdx = Math.min(anchorLoc.line.index, loc.line.index);
            const endIdx = Math.max(anchorLoc.line.index, loc.line.index);
            if (op === "y") {
              const clamped = clampNormalPos(
                view.state.doc,
                at(lines, startIdx).from,
              );
              dispatchPatch(
                view,
                view.state.tr.setSelection(
                  TextSelection.create(view.state.doc, clamped),
                ),
                clearPending({
                  mode: "normal",
                  visualAnchor: null,
                  register: buildLinewiseRegister(
                    view.state.doc,
                    lines,
                    startIdx,
                    endIdx,
                  ),
                }),
                false,
              );
            } else {
              deleteLineRange(view, lines, startIdx, endIdx, op === "c");
            }
            return true;
          }
        }
        const { from, to } = view.state.selection;
        applyCharwiseOperator(view, op, from, to);
        return true;
      }

      if (key === "~") {
        const { from, to } = view.state.selection;
        const edits: Array<{
          from: number;
          to: number;
          text: string;
          marks: readonly Mark[];
        }> = [];
        view.state.doc.nodesBetween(from, to, (node, pos) => {
          if (!node.isText || !node.text) return;
          const start = Math.max(from, pos);
          const end = Math.min(to, pos + node.nodeSize);
          if (start >= end) return;
          const sliceText = node.text.slice(start - pos, end - pos);
          const toggled = [...sliceText]
            .map((ch) =>
              ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase(),
            )
            .join("");
          if (toggled !== sliceText) {
            edits.push({
              from: start,
              to: end,
              text: toggled,
              marks: node.marks,
            });
          }
        });
        const tr = closeHistory(view.state.tr);
        for (let i = edits.length - 1; i >= 0; i--) {
          const edit = at(edits, i);
          tr.replaceWith(
            edit.from,
            edit.to,
            view.state.schema.text(edit.text, edit.marks),
          );
        }
        tr.setSelection(
          TextSelection.create(tr.doc, clampNormalPos(tr.doc, from)),
        );
        dispatchPatch(
          view,
          tr,
          clearPending({ mode: "normal", visualAnchor: null }),
          edits.length > 0,
        );
        return true;
      }

      // Swallow unrecognized single-character keys in Visual mode so they don't mutate the doc
      return key.length === 1;
    }

    // ---- NORMAL MODE COMMANDS ----
    if (pluginState.operator) {
      // Invalid motion after operator cancels the pending operator
      dispatchPatch(view, view.state.tr, clearPending(), false);
      return true;
    }

    switch (key) {
      case "i": {
        dispatchPatch(
          view,
          closeHistory(view.state.tr),
          clearPending({ mode: "insert", desiredCol: null }),
          false,
        );
        return true;
      }
      case "I": {
        const pos = unitPos(loc.line, firstNonBlankCol(loc.line));
        dispatchPatch(
          view,
          closeHistory(view.state.tr).setSelection(
            TextSelection.create(view.state.doc, pos),
          ),
          clearPending({ mode: "insert", desiredCol: null }),
          false,
        );
        return true;
      }
      case "a": {
        const unit = loc.line.units[loc.col];
        const pos = unit ? unit.to : loc.line.to;
        dispatchPatch(
          view,
          closeHistory(view.state.tr).setSelection(
            TextSelection.create(view.state.doc, pos),
          ),
          clearPending({ mode: "insert", desiredCol: null }),
          false,
        );
        return true;
      }
      case "A": {
        dispatchPatch(
          view,
          closeHistory(view.state.tr).setSelection(
            TextSelection.create(view.state.doc, loc.line.to),
          ),
          clearPending({ mode: "insert", desiredCol: null }),
          false,
        );
        return true;
      }
      case "o": {
        openNewLine(view, true);
        return true;
      }
      case "O": {
        openNewLine(view, false);
        return true;
      }
      case "s": {
        const unit = loc.line.units[loc.col];
        if (!unit) {
          dispatchPatch(
            view,
            closeHistory(view.state.tr),
            clearPending({ mode: "insert", desiredCol: null }),
            false,
          );
          return true;
        }
        const endCol = Math.min(
          loc.line.units.length - 1,
          loc.col + totalCount - 1,
        );
        applyCharwiseOperator(
          view,
          "c",
          unit.from,
          at(loc.line.units, endCol).to,
        );
        return true;
      }
      case "S": {
        const endIdx = Math.min(
          lines.length - 1,
          loc.line.index + totalCount - 1,
        );
        deleteLineRange(view, lines, loc.line.index, endIdx, true);
        return true;
      }
      case "v":
      case "V": {
        const nextMode: VimMode = key === "v" ? "visual" : "visual-line";
        const anchor = unitPos(loc.line, loc.col);
        const sel = selectVisualRange(
          view.state.doc,
          lines,
          nextMode,
          anchor,
          anchor,
        );
        dispatchPatch(
          view,
          view.state.tr.setSelection(sel),
          clearPending({
            mode: nextMode,
            visualAnchor: anchor,
            desiredCol: null,
          }),
          false,
        );
        return true;
      }
      case "d":
      case "c":
      case "y": {
        dispatchPatch(
          view,
          view.state.tr,
          { operator: key, awaiting: null },
          false,
        );
        return true;
      }
      case "D": {
        if (!loc.line.units.length) return true;
        applyCharwiseOperator(
          view,
          "d",
          at(loc.line.units, loc.col).from,
          loc.line.to,
        );
        return true;
      }
      case "C": {
        if (!loc.line.units.length) {
          dispatchPatch(
            view,
            closeHistory(view.state.tr),
            clearPending({ mode: "insert", desiredCol: null }),
            false,
          );
          return true;
        }
        applyCharwiseOperator(
          view,
          "c",
          at(loc.line.units, loc.col).from,
          loc.line.to,
        );
        return true;
      }
      case "Y": {
        const endIdx = Math.min(
          lines.length - 1,
          loc.line.index + totalCount - 1,
        );
        dispatchPatch(
          view,
          view.state.tr,
          clearPending({
            register: buildLinewiseRegister(
              view.state.doc,
              lines,
              loc.line.index,
              endIdx,
            ),
          }),
          false,
        );
        return true;
      }
      case "x":
      case "Delete": {
        if (!loc.line.units.length) return true;
        const endCol = Math.min(
          loc.line.units.length - 1,
          loc.col + totalCount - 1,
        );
        applyCharwiseOperator(
          view,
          "d",
          at(loc.line.units, loc.col).from,
          at(loc.line.units, endCol).to,
        );
        return true;
      }
      case "X": {
        if (!loc.line.units.length || loc.col === 0) return true;
        const startCol = Math.max(0, loc.col - totalCount);
        applyCharwiseOperator(
          view,
          "d",
          at(loc.line.units, startCol).from,
          at(loc.line.units, loc.col).from,
        );
        return true;
      }
      case "r": {
        dispatchPatch(view, view.state.tr, { awaiting: "r" }, false);
        return true;
      }
      case "p": {
        putRegister(view, pluginState.register, false);
        return true;
      }
      case "P": {
        putRegister(view, pluginState.register, true);
        return true;
      }
      case "u": {
        const dispatchHistory = (tr: Transaction) => {
          tr.setMeta(composerVimPluginKey, {
            type: "patch",
            patch: {},
          } satisfies VimMeta);
          view.dispatch(tr);
        };
        for (let i = 0; i < totalCount; i++) {
          if (!undo(view.state, dispatchHistory)) break;
        }
        const clamped = clampNormalPos(
          view.state.doc,
          view.state.selection.head,
        );
        if (clamped !== view.state.selection.head) {
          dispatchPatch(
            view,
            view.state.tr.setSelection(
              TextSelection.create(view.state.doc, clamped),
            ),
            clearPending(),
            false,
          );
        } else if (pendingDisplay(pluginState)) {
          dispatchPatch(view, view.state.tr, clearPending(), false);
        }
        return true;
      }
      case "J": {
        if (loc.line.index >= lines.length - 1) return true;
        const nextLine = at(lines, loc.line.index + 1);
        if (loc.line.blockPos !== nextLine.blockPos) {
          let hasInterveningBlock = false;
          view.state.doc.nodesBetween(
            loc.line.to,
            nextLine.from,
            (node, pos) => {
              if (pos >= loc.line.to && pos + node.nodeSize <= nextLine.from) {
                hasInterveningBlock = true;
                return false;
              }
              return !hasInterveningBlock;
            },
          );
          if (hasInterveningBlock) {
            if (pendingDisplay(pluginState)) {
              dispatchPatch(view, view.state.tr, clearPending(), false);
            }
            return true;
          }
        }
        const nextFirstCol = firstNonBlankCol(nextLine);
        const nextTextStart = unitPos(nextLine, nextFirstCol);
        const needsSpace =
          loc.line.units.length > 0 &&
          nextLine.units.length > 0 &&
          !/\s/.test(at(loc.line.units, loc.line.units.length - 1).char);
        const tr = closeHistory(view.state.tr);
        tr.replaceWith(
          loc.line.to,
          nextTextStart,
          needsSpace ? [view.state.schema.text(" ")] : [],
        );
        tr.setSelection(
          TextSelection.create(tr.doc, clampNormalPos(tr.doc, loc.line.to)),
        );
        dispatchPatch(view, tr, clearPending({ desiredCol: null }));
        return true;
      }
      case "~": {
        const unit = loc.line.units[loc.col];
        if (!unit || unit.isAtom) return true;
        const toggled =
          unit.char === unit.char.toLowerCase()
            ? unit.char.toUpperCase()
            : unit.char.toLowerCase();
        const tr = closeHistory(view.state.tr).insertText(
          toggled,
          unit.from,
          unit.to,
        );
        const nextCol = Math.min(loc.line.units.length - 1, loc.col + 1);
        tr.setSelection(
          TextSelection.create(tr.doc, unitPos(loc.line, nextCol)),
        );
        dispatchPatch(view, tr, clearPending());
        return true;
      }
      case "Backspace": {
        const targetCol = Math.max(0, loc.col - totalCount);
        dispatchPatch(
          view,
          view.state.tr.setSelection(
            TextSelection.create(view.state.doc, unitPos(loc.line, targetCol)),
          ),
          clearPending(),
          false,
        );
        return true;
      }
      default:
        // Prevent unrecognized printable keys from typing text in Normal mode
        return key.length === 1;
    }
  };

  return { plugin, handleKeyDown };
}
