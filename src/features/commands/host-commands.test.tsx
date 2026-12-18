// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { Context } from "@deepseek-ai/cordis";
import { CommandsService } from "./service";
import { pluginHarness } from "./plugin-testing";
import { ShortcutsService } from "../shortcuts/service";
import {
  registerAppShortcuts,
  registerNavigationShortcuts,
} from "../../app/shortcuts";
import { createNavigationController } from "../navigation/controller";
import { createMemoryHistory } from "../navigation/history";
import { createAppearance } from "../../shared/theme/service";
import {
  registerMessageList,
  registerRowThread,
  selectedMessage,
} from "../messages/message-selection";
import { captureSelectedQuote } from "../messages/selection-quote";
import type { ChannelMessage } from "../relay/contracts";

const roots: Context[] = [];
const cleanups: Array<() => void> = [];

function message(id: string): ChannelMessage {
  return {
    id,
    channelId: "ch-1",
    pubkey: "pub-1",
    content: `msg ${id}`,
    createdAt: 1,
    kind: 9,
    tags: [],
  } as unknown as ChannelMessage;
}

async function setup() {
  const root = new Context();
  roots.push(root);
  const plugin = pluginHarness(root, ["commands", "shortcuts"]);
  const shortcuts = new ShortcutsService(root);
  const commands = new CommandsService(root);
  const appearance = createAppearance();
  const openSettings = vi.fn();
  const disposeShortcuts = registerAppShortcuts(
    shortcuts,
    appearance,
    openSettings,
    true,
    vi.fn(),
    undefined,
    commands,
  );
  cleanups.push(() => {
    disposeShortcuts();
    appearance.dispose();
  });
  const pluginCtx = await plugin.start();
  return { root, shortcuts, commands, pluginCtx, openSettings };
}

afterEach(async () => {
  while (cleanups.length > 0) cleanups.pop()?.();
  document.body.innerHTML = "";
  while (roots.length > 0) await roots.pop()?.fiber.dispose();
});

describe("host commands", () => {
  it("exposes settings, sidebar, conversation, pane, and message commands to plugins", async () => {
    const { pluginCtx, openSettings } = await setup();

    expect(pluginCtx.commands.run("settings.open")).toBe(true);
    expect(openSettings).toHaveBeenCalledTimes(1);

    // Sidebar + conversation stepping
    const clicked: string[] = [];
    document.body.innerHTML = `
      <aside id="shell-navigation">
        <nav aria-label="Subscribed channels">
          <button data-channel-id="c1" aria-current="page">General</button>
          <button data-channel-id="c2">Random</button>
          <button data-channel-id="c3"><span data-channel-needs-you="true"></span>Unread</button>
        </nav>
      </aside>
    `;
    for (const btn of document.querySelectorAll<HTMLButtonElement>(
      "button[data-channel-id]",
    )) {
      btn.addEventListener("click", () => {
        if (btn.dataset.channelId) clicked.push(btn.dataset.channelId);
      });
    }

    expect(pluginCtx.commands.run("sidebar.focusActive")).toBe(true);
    expect(document.activeElement).toBe(
      document.querySelector('[data-channel-id="c1"]'),
    );

    // Stepping sidebar rows moves focus and scrolls into view without clicking/opening, stopping at bounds.
    const c2 = document.querySelector<HTMLButtonElement>(
      '[data-channel-id="c2"]',
    );
    const scrolled = vi.fn();
    if (c2) c2.scrollIntoView = scrolled;
    expect(pluginCtx.commands.canRun("sidebar.focusPrev")).toBe(false);
    expect(pluginCtx.commands.run("sidebar.focusNext")).toBe(true);
    expect(document.activeElement).toBe(c2);
    expect(scrolled).toHaveBeenCalledWith({ block: "nearest" });
    expect(pluginCtx.commands.run("sidebar.focusNext")).toBe(true);
    expect(document.activeElement).toBe(
      document.querySelector('[data-channel-id="c3"]'),
    );
    expect(pluginCtx.commands.canRun("sidebar.focusNext")).toBe(false);
    expect(pluginCtx.commands.run("sidebar.focusPrev")).toBe(true);
    expect(document.activeElement).toBe(
      document.querySelector('[data-channel-id="c2"]'),
    );
    expect(clicked).toEqual([]);

    // From a non-row sidebar control (e.g. a section toggle between rows), step from its position.
    const sectionToggle = document.createElement("button");
    sectionToggle.textContent = "Section";
    const c2El = document.querySelector('[data-channel-id="c2"]');
    c2El?.parentElement?.insertBefore(sectionToggle, c2El);
    sectionToggle.focus();
    expect(pluginCtx.commands.run("sidebar.focusNext")).toBe(true);
    expect(document.activeElement).toBe(c2El);
    sectionToggle.focus();
    expect(pluginCtx.commands.run("sidebar.focusPrev")).toBe(true);
    expect(document.activeElement).toBe(
      document.querySelector('[data-channel-id="c1"]'),
    );
    sectionToggle.remove();

    // Non-conversation sidebar card rows are also stepped.
    const cardBody = document.createElement("div");
    cardBody.setAttribute("data-contribution-body", "");
    const cardRow = document.createElement("button");
    cardRow.textContent = "Plugin destination";
    cardBody.append(cardRow);
    document.getElementById("shell-navigation")?.append(cardBody);
    (
      document.querySelector('[data-channel-id="c3"]') as HTMLElement | null
    )?.focus();
    expect(pluginCtx.commands.run("sidebar.focusNext")).toBe(true);
    expect(document.activeElement).toBe(cardRow);
    cardBody.remove();

    // From outside the sidebar, sidebar.focusNext starts on the active row.
    (document.activeElement as HTMLElement | null)?.blur();
    expect(pluginCtx.commands.run("sidebar.focusNext")).toBe(true);
    expect(document.activeElement).toBe(
      document.querySelector('[data-channel-id="c1"]'),
    );
    expect(clicked).toEqual([]);

    expect(pluginCtx.commands.run("conversation.next")).toBe(true);
    expect(clicked).toEqual(["c2"]);

    expect(pluginCtx.commands.run("conversation.nextUnread")).toBe(true);
    expect(clicked).toEqual(["c2", "c3"]);

    // Pane close dispatches buzz:close-active-tab
    const onClose = vi.fn((event: Event) => event.preventDefault());
    window.addEventListener("buzz:close-active-tab", onClose);
    cleanups.push(() =>
      window.removeEventListener("buzz:close-active-tab", onClose),
    );
    expect(pluginCtx.commands.run("pane.close")).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);

    // A terminal keeps its own tab, as with the Close tab shortcut.
    const terminal = document.createElement("div");
    terminal.className = "xterm";
    const input = document.createElement("textarea");
    terminal.append(input);
    document.body.append(terminal);
    input.focus();
    expect(pluginCtx.commands.canRun("pane.close")).toBe(false);
    expect(pluginCtx.commands.run("pane.close")).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("drives message navigation, actions, and thread opening without exposing DOM handles", async () => {
    const { root, pluginCtx } = await setup();
    const list = document.createElement("div");
    const rows = [message("m1"), message("m2"), message("m3")];
    const openedActions = vi.fn();
    const openedThread = vi.fn();

    for (const row of rows) {
      const el = document.createElement("div");
      el.dataset.messageId = row.id;
      const box = document.createElement("div");
      box.dataset.layout = "row";
      box.addEventListener("keydown", (event) => {
        if (event.shiftKey && event.key === "F10") {
          event.preventDefault();
          openedActions(row.id);
        }
      });
      // Only m2 can open a thread, through its row's registered action.
      if (row.id === "m2")
        cleanups.push(
          registerRowThread(box, { open: () => () => openedThread(row.id) }),
        );
      el.append(box);
      list.append(el);
    }
    document.body.append(list);

    const unregister = registerMessageList(list, {
      row: (id) => rows.find((r) => r.id === id),
      newest: () => "m3",
      canEdit: () => false,
      edit: () => {},
      canDelete: () => false,
      remove: () => {},
      canMarkUnread: () => false,
      markUnread: () => {},
      composer: () => null,
      canQuote: () => false,
      quote: () => false,
    });
    cleanups.push(unregister);

    expect(pluginCtx.commands.run("message.focusLast")).toBe(true);
    expect(selectedMessage()?.row.id).toBe("m3");
    expect(pluginCtx.commands.canRun("message.openThread")).toBe(false);

    expect(pluginCtx.commands.run("message.focusPrev")).toBe(true);
    expect(selectedMessage()?.row.id).toBe("m2");

    expect(pluginCtx.commands.run("message.openActions")).toBe(true);
    expect(openedActions).toHaveBeenCalledWith("m2");

    // An active keymap scope that swallows all keys must still intercept normal
    // Shift+F10, while message.openActions' synthetic Shift+F10 bypasses it.
    const swallowAll = vi.fn(() => true);
    const popScope = root.shortcuts.pushScope(swallowAll);
    const manualKey = new KeyboardEvent("keydown", {
      key: "F10",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.activeElement?.dispatchEvent(manualKey);
    expect(swallowAll).toHaveBeenCalledTimes(1);
    expect(openedActions).toHaveBeenCalledTimes(1);

    expect(pluginCtx.commands.run("message.openActions")).toBe(true);
    expect(openedActions).toHaveBeenCalledTimes(2);
    expect(swallowAll).toHaveBeenCalledTimes(1);
    popScope();

    expect(pluginCtx.commands.run("message.openThread")).toBe(true);
    expect(openedThread).toHaveBeenCalledWith("m2");

    expect(pluginCtx.commands.run("message.focusFirst")).toBe(true);
    expect(selectedMessage()?.row.id).toBe("m1");

    expect(pluginCtx.commands.run("message.focusNext")).toBe(true);
    expect(selectedMessage()?.row.id).toBe("m2");
  });

  it("exposes composer.focus, message action commands, and navigation commands to plugins", async () => {
    const { shortcuts, commands, pluginCtx } = await setup();

    // composer.focus focuses the active pane's composer and stays out of terminals
    const main = document.createElement("main");
    main.id = "main-content";
    const workspace = document.createElement("div");
    workspace.setAttribute("data-main-workspace", "");
    const composer = document.createElement("input");
    composer.setAttribute("data-tab-focus", "");
    Object.defineProperty(composer, "getClientRects", {
      value: () => [{ x: 10, y: 10, width: 100, height: 24 }],
    });
    Object.defineProperty(composer, "getBoundingClientRect", {
      value: () => ({ x: 10, y: 10, width: 100, height: 24 }),
    });
    workspace.append(composer);
    main.append(workspace);
    document.body.append(main);
    Object.defineProperty(document, "elementsFromPoint", {
      configurable: true,
      value: () => [workspace],
    });
    cleanups.push(() => Reflect.deleteProperty(document, "elementsFromPoint"));

    expect(pluginCtx.commands.canRun("composer.focus")).toBe(true);
    expect(pluginCtx.commands.run("composer.focus")).toBe(true);
    expect(document.activeElement).toBe(composer);

    const terminal = document.createElement("div");
    terminal.className = "xterm";
    const termInput = document.createElement("textarea");
    terminal.append(termInput);
    document.body.append(terminal);
    termInput.focus();
    expect(pluginCtx.commands.canRun("composer.focus")).toBe(false);
    expect(pluginCtx.commands.run("composer.focus")).toBe(false);
    terminal.remove();

    // Message action commands: edit, react, reactLatest, reply, markUnread, delete, quoteSelection
    const list = document.createElement("div");
    const rows = [message("m1"), message("m2")];
    const rowElements = new Map<string, HTMLElement>();

    for (const row of rows) {
      const el = document.createElement("div");
      el.dataset.messageId = row.id;
      const box = document.createElement("div");
      box.dataset.layout = "row";
      const body = document.createElement("p");
      body.textContent = row.content;
      const toolbar = document.createElement("div");
      toolbar.setAttribute("role", "group");
      const reactWrap = document.createElement("span");
      reactWrap.setAttribute("data-reaction-tool", "");
      const reactBtn = document.createElement("button");
      reactBtn.setAttribute("aria-haspopup", "dialog");
      reactBtn.addEventListener("click", () => {
        reactBtn.setAttribute("aria-expanded", "true");
      });
      reactWrap.append(reactBtn);
      const replyBtn = document.createElement("button");
      replyBtn.setAttribute("aria-label", "Reply");
      replyBtn.addEventListener("click", () => {
        el.dataset.replyOpen = "true";
      });
      toolbar.append(reactWrap, replyBtn);
      box.append(body, toolbar);
      el.append(box);
      list.append(el);
      rowElements.set(row.id, el);
    }
    document.body.append(list);

    cleanups.push(
      registerMessageList(list, {
        row: (id) => rows.find((r) => r.id === id),
        newest: () => "m2",
        canEdit: (row) => row.id === "m1",
        edit: (row) => {
          rowElements.get(row.id)?.setAttribute("data-editing", "true");
        },
        canDelete: (row) => row.id === "m1",
        remove: (row) => {
          rowElements.get(row.id)?.setAttribute("data-delete-pending", "true");
        },
        canMarkUnread: () => true,
        markUnread: (row) => {
          rowElements.get(row.id)?.setAttribute("data-unread-from", "true");
        },
        composer: () => composer,
        canQuote: () => true,
        quote: (html) => {
          composer.value += html;
          return true;
        },
      }),
    );

    const m1El = rowElements.get("m1");
    const m2El = rowElements.get("m2");
    if (!m1El || !m2El) throw new Error("Expected message rows");

    expect(pluginCtx.commands.run("message.focusFirst")).toBe(true);
    expect(selectedMessage()?.row.id).toBe("m1");

    expect(pluginCtx.commands.canRun("message.edit")).toBe(true);
    expect(pluginCtx.commands.run("message.edit")).toBe(true);
    expect(m1El.dataset.editing).toBe("true");

    expect(pluginCtx.commands.run("message.react")).toBe(true);
    expect(
      m1El
        .querySelector("[data-reaction-tool] button")
        ?.getAttribute("aria-expanded"),
    ).toBe("true");

    expect(pluginCtx.commands.run("message.reply")).toBe(true);
    expect(m1El.dataset.replyOpen).toBe("true");

    expect(pluginCtx.commands.run("message.markUnread")).toBe(true);
    expect(m1El.dataset.unreadFrom).toBe("true");

    expect(pluginCtx.commands.run("message.delete")).toBe(true);
    expect(m1El.dataset.deletePending).toBe("true");

    // Quote selected text inside a message row into the composer
    const bodyText = m1El.querySelector("p")?.firstChild;
    const selection = window.getSelection();
    if (!bodyText || !selection) throw new Error("Expected message text node");
    const range = document.createRange();
    range.setStart(bodyText, 0);
    range.setEnd(bodyText, 3);
    selection.removeAllRanges();
    selection.addRange(range);
    captureSelectedQuote();
    expect(pluginCtx.commands.canRun("message.quoteSelection")).toBe(true);
    expect(pluginCtx.commands.run("message.quoteSelection")).toBe(true);
    expect(composer.value).toContain("msg");
    selection.removeAllRanges();

    // message.reactLatest selects newest (m2) and opens its reaction trigger
    expect(pluginCtx.commands.run("message.reactLatest")).toBe(true);
    expect(selectedMessage()?.row.id).toBe("m2");
    expect(
      m2El
        .querySelector("[data-reaction-tool] button")
        ?.getAttribute("aria-expanded"),
    ).toBe("true");
    expect(pluginCtx.commands.canRun("message.edit")).toBe(false);
    expect(pluginCtx.commands.canRun("message.delete")).toBe(false);

    // Navigation & shortcuts help commands exercised against a real NavigationController
    const controller = createNavigationController(createMemoryHistory());
    const { navigation } = controller;
    cleanups.push(
      registerNavigationShortcuts(shortcuts, navigation, commands),
      () => controller.dispose(),
    );
    const currentTarget = () => navigation.snapshot().attempt.entry.target;

    expect(pluginCtx.commands.canRun("navigation.back")).toBe(false);
    expect(pluginCtx.commands.canRun("navigation.forward")).toBe(false);

    expect(pluginCtx.commands.run("navigation.home")).toBe(true);
    await vi.waitFor(() =>
      expect(currentTarget()).toEqual({ version: 1, kind: "home" }),
    );

    expect(pluginCtx.commands.run("shortcuts.help")).toBe(true);
    await vi.waitFor(() =>
      expect(currentTarget()).toEqual({
        version: 1,
        kind: "settings",
        section: "shortcuts",
      }),
    );

    // navigation.back honors allowInVisit while a visit dialog is open
    const visitDialog = document.createElement("div");
    visitDialog.setAttribute("role", "dialog");
    visitDialog.setAttribute("aria-modal", "true");
    visitDialog.setAttribute("data-navigation-visit", "");
    document.body.append(visitDialog);
    expect(pluginCtx.commands.canRun("navigation.home")).toBe(false);
    expect(pluginCtx.commands.canRun("navigation.back")).toBe(true);
    expect(pluginCtx.commands.run("navigation.back")).toBe(true);
    await vi.waitFor(() =>
      expect(currentTarget()).toEqual({ version: 1, kind: "home" }),
    );

    expect(pluginCtx.commands.canRun("navigation.forward")).toBe(true);
    expect(pluginCtx.commands.run("navigation.forward")).toBe(true);
    await vi.waitFor(() =>
      expect(currentTarget()).toEqual({
        version: 1,
        kind: "settings",
        section: "shortcuts",
      }),
    );
    visitDialog.remove();
  });
});
