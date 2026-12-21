// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { createRef, useState, type RefObject } from "react";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { EditorState, TextSelection } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditableInput } from "./EditableInput";
import { composerSchema } from "./composer-document";
import type { ComposerInputElement } from "./composer-dom";
import { composerMarkdown } from "./composer-markdown";
import {
  createComposerVimPlugin,
  type ComposerInputMode,
  type VimState,
} from "./composer-vim";
import { mentionDraft, type MentionDraft } from "./mention-draft";
import {
  composerVimModePreference,
  setComposerVimModePreference,
} from "./vim-mode-preference";

afterEach(() => {
  cleanup();
  setComposerVimModePreference(false);
  localStorage.clear();
});

function mountVimEditor(
  initial: string | MentionDraft = "",
  options: {
    mode?: ComposerInputMode;
    onKeyDown?: (event: React.KeyboardEvent<ComposerInputElement>) => void;
    onParentKeyDown?: (event: KeyboardEvent) => void;
    popupOpen?: boolean;
  } = {},
) {
  const ref = createRef<ComposerInputElement>();
  let draft: MentionDraft = mentionDraft(initial);
  let vimState: VimState | null = null;
  let setPopup!: (open: boolean) => void;
  let setInputMode!: (mode: ComposerInputMode) => void;

  function Harness({
    inputRef,
  }: {
    inputRef: RefObject<ComposerInputElement | null>;
  }) {
    const [value, setValue] = useState(draft);
    const [popup, setPopupState] = useState(options.popupOpen ?? false);
    const [mode, setModeState] = useState<ComposerInputMode>(
      options.mode ?? "vim",
    );
    setPopup = setPopupState;
    setInputMode = setModeState;
    return (
      <div>
        <EditableInput
          ref={inputRef}
          draft={value}
          value={value.text}
          disabled={false}
          placeholder="Draft"
          maxLength={16000}
          composerInputMode={mode}
          onVimStateChange={(next) => {
            vimState = next;
          }}
          decorationsFor={(current) =>
            current.recipients.map(({ start, end, name }) => ({
              start,
              end,
              content: <span data-mention="">@{name}</span>,
            }))
          }
          onFormatsChange={() => {}}
          onDraftChange={(next) => {
            draft = next;
            setValue(next);
          }}
          onKeyDown={options.onKeyDown}
        />
        {popup && (
          <div role="listbox" aria-label="Mention suggestions">
            <div role="option" aria-selected="true" tabIndex={-1}>
              Alice
            </div>
          </div>
        )}
      </div>
    );
  }

  const rendered = render(<Harness inputRef={ref} />);
  if (options.onParentKeyDown) {
    rendered.container.addEventListener("keydown", options.onParentKeyDown);
  }
  const input = ref.current;
  if (!input) throw new Error("Editor did not mount");
  input.focus();

  const press = (
    key: string,
    init: Partial<KeyboardEventInit> = {},
  ): boolean => {
    let notPrevented = true;
    act(() => {
      notPrevented = fireEvent.keyDown(input, { key, ...init });
    });
    return notPrevented;
  };

  const keys = (seq: string) => {
    for (const ch of seq) press(ch);
  };

  return {
    input,
    press,
    keys,
    setRange: (start: number, end = start) => {
      act(() => {
        input.setSelectionRange(start, end);
      });
    },
    text: () => draft.text,
    draft: () => draft,
    selection: () => ({
      start: input.selectionStart,
      end: input.selectionEnd,
    }),
    vimState: () => vimState,
    setPopup: (open: boolean) => act(() => setPopup(open)),
    setInputMode: (mode: ComposerInputMode) => act(() => setInputMode(mode)),
  };
}

describe("composer Vim mode", () => {
  it("stays completely inactive in standard mode", () => {
    const ed = mountVimEditor("hello world", { mode: "standard" });
    expect(ed.input).not.toHaveAttribute("data-vim-mode");
    ed.press("Escape");
    expect(ed.input).not.toHaveAttribute("data-vim-mode");
    expect(ed.vimState()).toBeNull();
  });

  it("transitions Insert -> Normal on Escape without blurring, and propagates Escape in clean Normal mode", () => {
    const parentKeyDown = vi.fn();
    const ed = mountVimEditor("hello", { onParentKeyDown: parentKeyDown });
    ed.setRange(5);

    expect(ed.input).toHaveAttribute("data-vim-mode", "insert");
    expect(document.activeElement).toBe(ed.input);

    // First Escape exits Insert -> Normal without blurring or propagating to parent
    ed.press("Escape");
    expect(ed.input).toHaveAttribute("data-vim-mode", "normal");
    expect(document.activeElement).toBe(ed.input);
    expect(parentKeyDown).not.toHaveBeenCalled();
    // Cursor steps back onto last character ('o', offset 4)
    expect(ed.selection()).toEqual({ start: 4, end: 4 });

    // Second Escape in clean Normal mode propagates to parent (e.g. cancel edit)
    ed.press("Escape");
    expect(parentKeyDown).toHaveBeenCalledOnce();
    expect(ed.input).toHaveAttribute("data-vim-mode", "normal");
  });

  it("lets suggestion popups handle Escape first without leaving Insert mode", () => {
    const onKeyDown = vi.fn((event: React.KeyboardEvent) => {
      if (event.key === "Escape") event.preventDefault();
    });
    const ed = mountVimEditor("@al", {
      popupOpen: true,
      onKeyDown,
    });
    ed.setRange(3);

    expect(ed.input).toHaveAttribute("data-vim-mode", "insert");
    ed.press("Escape");
    expect(onKeyDown).toHaveBeenCalledOnce();
    expect(ed.input).toHaveAttribute("data-vim-mode", "insert");

    // Once popup closes, Escape exits Insert -> Normal
    ed.setPopup(false);
    ed.press("Escape");
    expect(ed.input).toHaveAttribute("data-vim-mode", "normal");
  });

  it("supports core motions: h/j/k/l, w/b/e, 0/^/$, gg/G, and counts", () => {
    const ed = mountVimEditor("  alpha beta\ngamma delta\nomega");
    ed.setRange(0);
    ed.press("Escape");

    // ^ jumps to first non-blank ('a' at 2)
    ed.press("^");
    expect(ed.selection().start).toBe(2);

    // w jumps to 'beta' (offset 8)
    ed.press("w");
    expect(ed.selection().start).toBe(8);

    // e jumps to end of 'beta' ('a' at 11)
    ed.press("e");
    expect(ed.selection().start).toBe(11);

    // b jumps back to 'beta' (offset 8)
    ed.press("b");
    expect(ed.selection().start).toBe(8);

    // 0 jumps to start of line (offset 0)
    ed.press("0");
    expect(ed.selection().start).toBe(0);

    // $ jumps to end of line ('a' at 11)
    ed.press("$");
    expect(ed.selection().start).toBe(11);

    // h moves left, l moves right
    ed.press("h");
    expect(ed.selection().start).toBe(10);
    ed.press("l");
    expect(ed.selection().start).toBe(11);

    // j moves down to line 2, k moves back up to line 1
    ed.press("j");
    expect(ed.selection().start).toBeGreaterThanOrEqual(13);
    expect(ed.selection().start).toBeLessThanOrEqual(23);
    ed.press("k");
    expect(ed.selection().start).toBe(11);

    // G jumps to last line ('omega', offset 25)
    ed.press("G");
    expect(ed.selection().start).toBe(25);

    // gg jumps to first line first non-blank (offset 2)
    ed.keys("gg");
    expect(ed.selection().start).toBe(2);

    // 2j jumps down two lines to line 3
    ed.keys("2j");
    expect(ed.selection().start).toBeGreaterThanOrEqual(25);
  });

  it("supports operators d/c/y/x/p/P/r/J and native undo/redo (u, Ctrl-r)", () => {
    const ed = mountVimEditor("one two three");
    ed.setRange(0);
    ed.press("Escape");

    // dw deletes "one "
    ed.keys("dw");
    expect(ed.text()).toBe("two three");

    // u undoes dw via native ProseMirror history
    ed.press("u");
    expect(ed.text()).toBe("one two three");

    // Ctrl-r redoes dw
    ed.press("r", { ctrlKey: true });
    expect(ed.text()).toBe("two three");

    // x deletes char under cursor ('t') and p puts it after 'w'
    ed.press("x");
    expect(ed.text()).toBe("wo three");
    ed.press("p");
    expect(ed.text()).toBe("wto three");

    // yw yanks "wto " and P pastes before cursor
    ed.press("0");
    ed.keys("yw");
    ed.press("P");
    expect(ed.text()).toBe("wto wto three");

    // cw deletes word (preserving separating whitespace) and enters insert mode
    ed.press("0");
    ed.keys("cw");
    expect(ed.input).toHaveAttribute("data-vim-mode", "insert");
    expect(ed.text()).toBe(" wto three");

    // r replaces single char in Normal mode
    ed.press("Escape");
    ed.press("w");
    ed.keys("rX");
    expect(ed.text()).toBe(" Xto three");
  });

  it("supports linewise operators dd/yy/p/P/o/O and cc", () => {
    const ed = mountVimEditor("first\nsecond\nthird");
    ed.setRange(0);
    ed.press("Escape");

    // dd deletes first line
    ed.keys("dd");
    expect(ed.text()).toBe("second\nthird");

    // p pastes deleted line below current line
    ed.press("p");
    expect(ed.text()).toBe("second\nfirst\nthird");

    // yy yanks current line ("first") and P pastes above
    ed.keys("yy");
    ed.press("P");
    expect(ed.text()).toBe("second\nfirst\nfirst\nthird");

    // o opens line below and enters insert mode
    ed.press("o");
    expect(ed.input).toHaveAttribute("data-vim-mode", "insert");
    expect(ed.text()).toBe("second\nfirst\n\nfirst\nthird");
  });

  it('supports text objects iw, aw, i", a", i(, and visual mode operations', () => {
    const ed = mountVimEditor('say "hello world" (ok)');
    ed.setRange(6); // inside "hello"
    ed.press("Escape");

    // diw deletes "hello"
    ed.keys("diw");
    expect(ed.text()).toBe('say " world" (ok)');

    // u restores
    ed.press("u");
    expect(ed.text()).toBe('say "hello world" (ok)');

    // di" deletes inside quotes
    ed.keys('di"');
    expect(ed.text()).toBe('say "" (ok)');

    // u restores, then da" deletes quotes too
    ed.press("u");
    ed.keys('da"');
    expect(ed.text()).toBe("say  (ok)");

    // Visual mode selection + d
    ed.press("u");
    ed.setRange(0);
    ed.keys("ve"); // selects "say"
    expect(ed.input).toHaveAttribute("data-vim-mode", "visual");
    ed.press("d");
    expect(ed.input).toHaveAttribute("data-vim-mode", "normal");
    expect(ed.text()).toBe(' "hello world" (ok)');
  });

  it("handles @mention atom tokens cleanly without corrupting them", () => {
    const initial: MentionDraft = {
      text: "hi @Alice ok",
      recipients: [{ pubkey: "a".repeat(64), name: "Alice", start: 3, end: 9 }],
    };
    const ed = mountVimEditor(initial);
    ed.setRange(0);
    ed.press("Escape");

    // w jumps from "hi" to @Alice atom
    ed.press("w");
    expect(ed.selection().start).toBe(3);

    // x deletes the whole @Alice atom cleanly
    ed.press("x");
    expect(ed.text()).toBe("hi  ok");
    expect(ed.draft().recipients).toEqual([]);

    // u restores the mention atom
    ed.press("u");
    expect(ed.text()).toBe("hi @Alice ok");
  });

  it("preserves @mention atoms across charwise and linewise delete/yank and put", () => {
    const pubkey = "a".repeat(64);
    const initial: MentionDraft = {
      text: "hi @Alice ok",
      recipients: [{ pubkey, name: "Alice", start: 3, end: 9 }],
    };
    const ed = mountVimEditor(initial);
    ed.setRange(0);
    ed.press("Escape");

    // Jump to @Alice, delete with x, move to end of line ($), put with p
    ed.keys("wx$p");
    expect(ed.text()).toBe("hi  ok@Alice");
    expect(ed.draft().recipients).toHaveLength(1);
    expect(ed.draft().recipients[0]).toMatchObject({ pubkey, name: "Alice" });

    // Linewise yy + p preserves @Alice on the duplicated line
    ed.keys("yyp");
    expect(ed.text()).toBe("hi  ok@Alice\nhi  ok@Alice");
    expect(ed.draft().recipients).toHaveLength(2);
    expect(ed.draft().recipients.every((r) => r.pubkey === pubkey)).toBe(true);
  });

  it("keeps emoji and non-BMP Unicode characters intact across Escape, x, and r", () => {
    const ed = mountVimEditor("hi 😀");
    // Place cursor after the emoji (end of "hi 😀" = 5 UTF-16 code units)
    ed.setRange(5);
    ed.press("Escape");

    // Escape should land at the start of 😀 (offset 3), not inside its surrogate pair
    expect(ed.selection().start).toBe(3);

    // x deletes the whole emoji without leaving an unpaired surrogate
    ed.press("x");
    expect(ed.text()).toBe("hi ");

    // u restores, then r replaces the whole emoji cleanly
    ed.press("u");
    expect(ed.text()).toBe("hi 😀");
    ed.keys("r!");
    expect(ed.text()).toBe("hi !");
  });

  it("preserves the active endpoint when extending Visual-Line selection upward with Vk", () => {
    const ed = mountVimEditor("one\ntwo\nthree");
    ed.setRange(0);
    ed.press("Escape");

    // Go to third line ("three"), enter Visual-Line mode, extend upward with k
    ed.keys("GVk");
    expect(ed.input).toHaveAttribute("data-vim-mode", "visual-line");
    // Deleting should remove both the second and third lines, leaving only "one"
    ed.press("d");
    expect(ed.input).toHaveAttribute("data-vim-mode", "normal");
    expect(ed.text()).toBe("one");

    // Undo and verify Vkk extends all the way up to line 1
    ed.press("u");
    expect(ed.text()).toBe("one\ntwo\nthree");
    ed.keys("GVkkd");
    expect(ed.text()).toBe("");
  });

  it("preserves @mention atoms when toggling case with ~ in Visual mode", () => {
    const pubkey = "b".repeat(64);
    const initial: MentionDraft = {
      text: "hi @Alice ok",
      recipients: [{ pubkey, name: "Alice", start: 3, end: 9 }],
    };
    const ed = mountVimEditor(initial);
    ed.setRange(0);
    ed.press("Escape");

    // Select the entire line in Visual mode and toggle case with ~
    ed.keys("v$~");
    expect(ed.input).toHaveAttribute("data-vim-mode", "normal");
    expect(ed.text()).toBe("HI @Alice OK");
    expect(ed.draft().recipients).toHaveLength(1);
    expect(ed.draft().recipients[0]).toMatchObject({ pubkey, name: "Alice" });
  });

  it("resolves cw and cW to the current word end, preserving separating whitespace", () => {
    const ed = mountVimEditor("one two");
    ed.setRange(0);
    ed.press("Escape");

    // cw on "one two" deletes only "one" and enters Insert mode before " two"
    ed.keys("cw");
    expect(ed.input).toHaveAttribute("data-vim-mode", "insert");
    expect(ed.text()).toBe(" two");

    // Undo and check single-character word "a b"
    ed.press("Escape");
    ed.press("u");
    const ed2 = mountVimEditor("a b");
    ed2.setRange(0);
    ed2.press("Escape");
    ed2.keys("cw");
    expect(ed2.input).toHaveAttribute("data-vim-mode", "insert");
    expect(ed2.text()).toBe(" b");

    // Check cW on "foo.bar baz" deletes "foo.bar" and keeps " baz"
    const ed3 = mountVimEditor("foo.bar baz");
    ed3.setRange(0);
    ed3.press("Escape");
    ed3.keys("cW");
    expect(ed3.input).toHaveAttribute("data-vim-mode", "insert");
    expect(ed3.text()).toBe(" baz");
  });

  it("handles cw, cW, dw, and w on an empty line without borrowing the previous line", () => {
    const ed = mountVimEditor("one\n\nthree");
    // Place cursor on the empty line (line index 1, offset 4)
    ed.setRange(4);
    ed.press("Escape");

    // cw on an empty line enters Insert mode without deleting from "one"
    ed.keys("cw");
    expect(ed.input).toHaveAttribute("data-vim-mode", "insert");
    expect(ed.text()).toBe("one\n\nthree");

    // cW on an empty line also leaves the preceding line intact
    ed.press("Escape");
    ed.keys("cW");
    expect(ed.input).toHaveAttribute("data-vim-mode", "insert");
    expect(ed.text()).toBe("one\n\nthree");

    // dw on an empty line deletes nothing and stays in Normal mode
    ed.press("Escape");
    ed.keys("dw");
    expect(ed.input).toHaveAttribute("data-vim-mode", "normal");
    expect(ed.text()).toBe("one\n\nthree");

    // Plain w on an empty line advances to "three" without touching "one"
    ed.keys("wx");
    expect(ed.text()).toBe("one\n\nhree");
  });

  it("preserves text marks when replacing a character with r", () => {
    const ed = mountVimEditor("hello world");
    // Bold "world" (offsets 6..11)
    ed.setRange(6, 11);
    act(() => {
      ed.input.toggleFormat("bold");
    });
    expect(composerMarkdown(ed.draft())).toBe("hello **world**");

    // Replace the first and middle characters of the bold word using r
    ed.setRange(0);
    ed.press("Escape");
    ed.keys("wrWllrL");
    expect(ed.text()).toBe("hello WoLld");
    expect(composerMarkdown(ed.draft())).toBe("hello **WoLld**");
  });

  it("preserves the line boundary and next-line indentation on dw at end of line", () => {
    const ed = mountVimEditor("one\n  two");
    ed.setRange(0);
    ed.press("Escape");
    ed.keys("dw");
    expect(ed.text()).toBe("\n  two");
  });

  it("does not match preceding-line brackets on an empty line for % or bracket text objects", () => {
    const ed = mountVimEditor("(\n)\n\nthree");
    ed.setRange(0);
    ed.press("Escape");
    // Move to the blank line after the closed pair
    ed.keys("jj");
    ed.keys("d%");
    expect(ed.text()).toBe("(\n)\n\nthree");

    // Bracket text object outside the closed pair on a blank line is also a no-op
    ed.keys("di(");
    expect(ed.text()).toBe("(\n)\n\nthree");
  });

  it("stays in Normal mode when u undoes back to an empty draft so Ctrl-r can redo", () => {
    const ed = mountVimEditor("");
    // Insert text into an initially empty composer, then Escape -> Normal
    act(() => {
      ed.input.insertText("hello");
    });
    expect(ed.text()).toBe("hello");
    ed.press("Escape");
    expect(ed.input).toHaveAttribute("data-vim-mode", "normal");

    // Undo back to empty: must stay in Normal mode, not treat as external reset
    ed.press("u");
    expect(ed.text()).toBe("");
    expect(ed.input).toHaveAttribute("data-vim-mode", "normal");

    // Ctrl-r redoes the insertion in Normal mode
    ed.press("r", { ctrlKey: true });
    expect(ed.text()).toBe("hello");
    expect(ed.input).toHaveAttribute("data-vim-mode", "normal");
  });

  it("prevents plain Enter from sending in Normal mode while allowing Mod+Enter and Insert Enter", () => {
    const received: { key: string; defaultPrevented: boolean }[] = [];
    const ed = mountVimEditor("line1\nline2", {
      onKeyDown: (event) => {
        received.push({
          key: event.key,
          defaultPrevented: event.defaultPrevented,
        });
      },
    });
    ed.setRange(0);

    // Enter in Insert mode is not prevented by Vim
    ed.press("Enter");
    expect(received.at(-1)).toEqual({ key: "Enter", defaultPrevented: false });

    // Enter in Normal mode moves to next line and prevents default (no accidental send)
    ed.press("Escape");
    ed.press("Enter");
    expect(received.at(-1)).toEqual({ key: "Enter", defaultPrevented: true });

    // Meta+Enter passes through in Normal mode so Mod+Enter can send
    ed.press("Enter", { metaKey: true });
    expect(received.at(-1)).toEqual({ key: "Enter", defaultPrevented: false });
  });

  it("collapses forward characterwise Visual selection onto the active character on Escape", () => {
    const ed = mountVimEditor("abc");
    ed.setRange(0);
    ed.press("Escape");

    // v selects "a", l extends to "b", Escape lands on "b", x deletes "b" -> "ac"
    ed.press("v");
    ed.press("l");
    ed.press("Escape");
    expect(ed.input).toHaveAttribute("data-vim-mode", "normal");
    ed.press("x");
    expect(ed.text()).toBe("ac");
  });

  it("skips the adjacent previous match when repeating t/T motions with ;", () => {
    const ed = mountVimEditor("ab,cd,ef");
    ed.setRange(0);
    ed.press("Escape");

    // t, lands on 'b'; ; skips the adjacent ',' and lands on 'd'; x deletes 'd'
    ed.press("t");
    ed.press(",");
    ed.press(";");
    ed.press("x");
    expect(ed.text()).toBe("ab,c,ef");

    // Backward T, from end lands on 'e'; ; skips adjacent ',' and lands on 'c'; x deletes 'c'
    ed.press("$");
    ed.press("T");
    ed.press(",");
    ed.press(";");
    ed.press("x");
    expect(ed.text()).toBe("ab,,ef");
  });

  it("preserves intervening markdown_table blocks when pressing J", () => {
    const source = "| a | b |\n| --- | --- |\n| 1 | 2 |";
    const doc = composerSchema.node("doc", null, [
      composerSchema.node("paragraph", null, [composerSchema.text("before")]),
      composerSchema.node("markdown_table", { source }),
      composerSchema.node("paragraph", null, [composerSchema.text("after")]),
    ]);
    const vim = createComposerVimPlugin({
      isEnabled: () => true,
      isEditable: () => true,
      isPopupOpen: () => false,
      cursorClass: "vim-cursor",
      cursorEolClass: "vim-cursor-eol",
    });
    const host = document.createElement("div");
    document.body.appendChild(host);
    const view = new EditorView(host, {
      state: EditorState.create({
        doc,
        selection: TextSelection.create(doc, 1),
        plugins: [vim.plugin],
      }),
      handleKeyDown: vim.handleKeyDown,
    });
    try {
      // Switch to Normal mode, then press J in the first paragraph before the table
      fireEvent.keyDown(view.dom, { key: "Escape" });
      fireEvent.keyDown(view.dom, { key: "J" });

      expect(view.state.doc.childCount).toBe(3);
      expect(view.state.doc.child(0).textContent).toBe("before");
      expect(view.state.doc.child(1).type.name).toBe("markdown_table");
      expect(view.state.doc.child(1).attrs.source).toBe(source);
      expect(view.state.doc.child(2).textContent).toBe("after");
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it("persists the Vim mode preference in localStorage and defaults to off", () => {
    expect(composerVimModePreference()).toBe(false);
    expect(setComposerVimModePreference(true)).toBeNull();
    expect(composerVimModePreference()).toBe(true);
    expect(localStorage.getItem("buzz-composer-vim-mode.v1")).toBe("on");
    expect(setComposerVimModePreference(false)).toBeNull();
    expect(composerVimModePreference()).toBe(false);
    expect(localStorage.getItem("buzz-composer-vim-mode.v1")).toBe("off");
  });
});
