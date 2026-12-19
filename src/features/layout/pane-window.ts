/**
 * Pop-out pane windows. From the multi-panel branch (PR #4856).
 *
 * The page opens a blank window in the person's gesture, and the desktop
 * host answers with a real window sharing this page's webview (see
 * `src-tauri/src/conversation_window.rs`). The page then draws the
 * conversation into that window's document through a portal, so identity,
 * the relay and every store stay here. The window's document takes this
 * document's styles and root attributes (theme, color mode, keyboard
 * modality) and keeps following them as they change.
 */

/** Opens a blank window for a pane; undefined where none can open. */
export function openPaneWindow(): Window | undefined {
  const width = Math.round(Math.min(560, window.screen.availWidth));
  const height = Math.round(Math.min(780, window.screen.availHeight));
  return (
    window.open("about:blank", "", `width=${width},height=${height}`) ??
    undefined
  );
}

/** Whether a page point lies well outside the window: popping out needs more
 * travel than a drop near the edge, so a slip doesn't tear a pane off. */
export function outsideWindow(point: Readonly<{ x: number; y: number }>) {
  const margin = 24;
  return (
    point.x < -margin ||
    point.y < -margin ||
    point.x > window.innerWidth + margin ||
    point.y > window.innerHeight + margin
  );
}

const styled = (node: Node): node is HTMLStyleElement | HTMLLinkElement =>
  node instanceof HTMLStyleElement ||
  (node instanceof HTMLLinkElement && node.rel === "stylesheet");

function syncAttributes(from: Element, to: Element) {
  for (const { name } of [...to.attributes])
    if (!from.hasAttribute(name)) to.removeAttribute(name);
  for (const { name, value } of [...from.attributes])
    if (to.getAttribute(name) !== value) to.setAttribute(name, value);
}

/**
 * Makes a window's document look like this one and keeps it so, returning
 * the element to draw into and a stop function.
 */
export function mirrorDocument(target: Window) {
  const doc = target.document;
  const copies = new Map<Node, ChildNode>();
  const copy = (node: Node) => {
    if (!styled(node) || copies.has(node)) return;
    const clone = node.cloneNode(true) as HTMLStyleElement | HTMLLinkElement;
    // A blank document's relative URLs may not resolve as this one's do.
    if (clone instanceof HTMLLinkElement)
      clone.href = (node as HTMLLinkElement).href;
    copies.set(node, clone);
    doc.head.append(clone);
  };
  for (const node of document.head.children) copy(node);
  syncAttributes(document.documentElement, doc.documentElement);
  syncAttributes(document.body, doc.body);
  const root = doc.createElement("div");
  root.className = "grid h-screen min-h-0";
  doc.body.append(root);
  const styles = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) copy(node);
      for (const node of record.removedNodes) {
        copies.get(node)?.remove();
        copies.delete(node);
      }
      // Hot reloads rewrite a style's text in place.
      const owner =
        record.target instanceof HTMLStyleElement
          ? record.target
          : record.target.parentElement;
      const clone = owner && copies.get(owner);
      if (clone) clone.textContent = owner.textContent;
    }
  });
  styles.observe(document.head, {
    childList: true,
    subtree: true,
    characterData: true,
  });
  const attributes = new MutationObserver(() => {
    syncAttributes(document.documentElement, doc.documentElement);
    syncAttributes(document.body, doc.body);
  });
  attributes.observe(document.documentElement, { attributes: true });
  attributes.observe(document.body, { attributes: true });
  return {
    root,
    stop() {
      styles.disconnect();
      attributes.disconnect();
      root.remove();
    },
  };
}

/** Calls back once when the person closes the window. */
export function onWindowClosed(target: Window, closed: () => void) {
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    stop();
    closed();
  };
  // `pagehide` reports a close; polling covers a host that skips it.
  const poll = window.setInterval(() => target.closed && finish(), 500);
  target.addEventListener("pagehide", finish);
  const stop = () => {
    window.clearInterval(poll);
    target.removeEventListener("pagehide", finish);
  };
  return () => {
    done = true;
    stop();
  };
}
