import { closeHistory } from "prosemirror-history";
import type { Node as EditorNode } from "prosemirror-model";
import { Plugin } from "prosemirror-state";
import type { NodeViewConstructor } from "prosemirror-view";
import styles from "./EditableInput.module.css";

const documentTaskItem: NodeViewConstructor = (node, view, getPos) => {
  const document = view.dom.ownerDocument;
  const dom = document.createElement("li");
  if (node.attrs.checked === null) return { dom, contentDOM: dom };

  dom.className = styles.taskItem ?? "";
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.disabled = !view.editable;
  checkbox.contentEditable = "false";
  const contentDOM = document.createElement("div");
  dom.append(checkbox, contentDOM);

  const updateCheckbox = (item: EditorNode) => {
    checkbox.checked = item.attrs.checked;
    checkbox.setAttribute(
      "aria-label",
      item.firstChild?.textContent.trim() || "Task",
    );
  };
  updateCheckbox(node);
  // Leave the caret in the editor on pointer activation. The checkbox remains
  // reachable independently with Tab and Space.
  checkbox.addEventListener("mousedown", (event) => event.preventDefault());
  // The editor's React keyboard handlers also delegate to the text caret.
  checkbox.addEventListener("keydown", (event) => event.stopPropagation());
  checkbox.addEventListener("change", () => {
    const pos = getPos();
    if (pos === undefined) return;
    const item = view.state.doc.nodeAt(pos);
    if (!item || item.type !== node.type || item.attrs.checked === null) return;
    if (view.editable) {
      view.dispatch(
        closeHistory(
          view.state.tr.setNodeAttribute(pos, "checked", checkbox.checked),
        ),
      );
    }
    const current = view.state.doc.nodeAt(pos);
    if (current) updateCheckbox(current);
  });
  return {
    dom,
    contentDOM,
    update(item) {
      if (item.type !== node.type || item.attrs.checked === null) return false;
      updateCheckbox(item);
      return true;
    },
    stopEvent: (event) => event.target === checkbox,
    ignoreMutation: (mutation) => mutation.target === checkbox,
  };
};

export const documentTaskControls = new Plugin({
  props: { nodeViews: { list_item: documentTaskItem } },
  view(view) {
    let editable = view.editable;
    return {
      update(view) {
        if (view.editable === editable) return;
        editable = view.editable;
        for (const checkbox of view.dom.querySelectorAll<HTMLInputElement>(
          `li.${styles.taskItem} > input[type="checkbox"]`,
        ))
          checkbox.disabled = !editable;
      },
    };
  },
});
