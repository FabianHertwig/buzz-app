// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type {
  ConversationKind,
  DetailsPolicy,
} from "../conversation/contracts";
import type { RelaySession } from "../relay/session";
import { type DetailsState, DetailsMessage } from "./DetailsMessage";
import { setDetailsDisplayPreference } from "./details-preference";
import { MessageRow } from "./MessageRow";
import styles from "./Messages.module.css";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  setDetailsDisplayPreference("open");
});

const details = (
  content: string,
  latestOwn: boolean,
  kept?: Map<string, DetailsState>,
) => (
  <DetailsMessage
    messageId="root"
    kept={kept}
    latestOwn={latestOwn}
    preview={
      <div>
        {content.split("\n\n").map((block) => (
          <p key={block}>{block}</p>
        ))}
      </div>
    }
  />
);
const long = "Findings brief\n\nMore of the findings follow.";

it("opens your agent's latest details message whole, and folds it in place", () => {
  render(details(long, true));
  const less = screen.getByRole("button", { name: "Show less" });
  expect(less).toHaveAttribute("aria-expanded", "true");
  fireEvent.click(less);
  const more = screen.getByRole("button", { name: "Show more" });
  expect(more).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(more);
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Show less" })).toBeInTheDocument();
});

it("keeps it open when a newer message arrives", () => {
  const view = render(details(long, true));
  view.rerender(details(long, false));
  expect(screen.getByRole("button", { name: "Show less" })).toBeInTheDocument();
});

it("collapses earlier details messages, and the latest when set to", () => {
  const view = render(details(long, false));
  const more = screen.getByRole("button", { name: "Show more" });
  expect(more).toHaveAttribute("aria-expanded", "false");
  // In a channel as in a thread, it expands in place, not in a dialog.
  fireEvent.click(more);
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Show less" })).toBeInTheDocument();
  view.unmount();
  setDetailsDisplayPreference("collapsed");
  render(details(long, true));
  expect(screen.getByRole("button", { name: "Show more" })).toBeInTheDocument();
  // Changed back while on screen, it opens.
  act(() => setDetailsDisplayPreference("open"));
  expect(screen.getByRole("button", { name: "Show less" })).toBeInTheDocument();
});

it("comes back as it was left when a list remounts it", () => {
  const kept = new Map<string, DetailsState>();
  const first = render(details(long, true, kept));
  fireEvent.click(screen.getByRole("button", { name: "Show less" }));
  first.unmount();
  // Still the latest, it stays folded; no longer the latest, it stays open.
  const second = render(details(long, true, kept));
  expect(screen.getByRole("button", { name: "Show more" })).toBeInTheDocument();
  second.unmount();
  kept.clear();
  render(details(long, true, kept)).unmount();
  render(details(long, false, kept));
  expect(screen.getByRole("button", { name: "Show less" })).toBeInTheDocument();
});

it("offers no toggle on an open details message that is only its brief", () => {
  render(details("Only a brief.", true));
  expect(screen.getByText("Only a brief.")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Show/ })).toBeNull();
});

const subscribe = () => () => {};
const noProfiles = new Map();
const session = (owner: string) =>
  ({
    channels: {
      list: () => ({ channels: [], status: "ready" }),
      subscribeList: subscribe,
    },
    messages: {},
    profiles: {
      subscribe,
      snapshot: () => noProfiles,
      owner: () => owner,
      ensure: async () => {},
    },
  }) as unknown as RelaySession;
const row = (viewer: string, latest: boolean, content = long) => (
  <MessageRow
    row={{
      id: "root",
      channelId: "channel",
      authorId: "agent",
      audience: "details",
      content,
      createdAt: 1,
      mentions: [],
      participants: [],
      attachments: [],
      reactions: [],
      replyCount: 0,
    }}
    profile={{ name: "Quinn", isAgent: true }}
    session={session("owner")}
    viewer={viewer}
    latest={latest}
    stackPrevious
    media={(url) => url}
    onOpenLink={() => false}
    day={false}
    retry={undefined}
  />
);

it.each([
  {
    case: "the latest, from the viewer's agent",
    viewer: "owner",
    latest: true,
    open: true,
  },
  {
    case: "the latest, from someone else's agent",
    viewer: "other",
    latest: true,
    open: false,
  },
  {
    case: "an earlier one, from the viewer's agent",
    viewer: "owner",
    latest: false,
    open: false,
  },
])("opens a details row only when it is $case", ({ viewer, latest, open }) => {
  render(row(viewer, latest));
  expect(
    screen.getByRole("button", { name: open ? "Show less" : "Show more" }),
  ).toBeInTheDocument();
});

it("folds a details row that the chat shows as text past a parse limit", () => {
  // GFM pads the 60 one-cell rows to the header's 200 columns: 12,200 cells,
  // past the table budget.
  const table = `|${"h|".repeat(200)}\n|${"-|".repeat(200)}\n${"|x|\n".repeat(60)}`;
  const content = `Plain brief\n\n${table}Plain ending`;
  const view = render(row("owner", true, content));
  expect(screen.getByText(/^Plain brief/).className).toBe(styles.plainText);
  // It opens whole, as the latest from the viewer's agent, and folds.
  fireEvent.click(screen.getByRole("button", { name: "Show less" }));
  expect(screen.getByRole("button", { name: "Show more" })).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  view.unmount();
  render(row("other", true, content));
  fireEvent.click(screen.getByRole("button", { name: "Show more" }));
  expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute(
    "aria-expanded",
    "true",
  );
});

it("folds text past a parse limit that is longer than the brief's lines", () => {
  // Past the depth limit: one line of text, which the style sheet clips.
  const content = `Plain brief [^1]\n\n[^1]: ${"- ".repeat(5_000)}x`;
  render(row("other", true, content));
  expect(screen.getByText(/^Plain brief/).className).toBe(styles.plainText);
  expect(screen.queryByRole("button", { name: /Show/ })).toBeNull();
  cleanup();
  // As a browser lays it out, clipped to the brief's lines.
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(
    function (this: HTMLElement) {
      return this.className === styles.plainText ? 900 : 0;
    },
  );
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(
    function (this: HTMLElement) {
      return this.className === styles.plainText ? 86 : 0;
    },
  );
  render(row("other", true, content));
  expect(screen.getByRole("button", { name: "Show more" })).toBeInTheDocument();
});

it("measures a text body again when an edit adds a line that the clip hides", async () => {
  // Past the depth limit: four lines of text, which the brief's lines hold.
  const content = `${">".repeat(101)} x\nline2\nline3\nline4`;
  const other = render(row("other", true, content));
  expect(screen.getByText(/^>+ x/).className).toBe(styles.plainText);
  expect(screen.queryByRole("button", { name: /Show/ })).toBeNull();
  // The same message, edited: the clip keeps its height.
  other.rerender(row("other", true, `${content}\nfifth`));
  expect(
    await screen.findByRole("button", { name: "Show more" }),
  ).toHaveAttribute("aria-expanded", "false");
  other.unmount();
  // Open as the latest from the viewer's agent, it offers Show less.
  const own = render(row("owner", true, content));
  expect(screen.queryByRole("button", { name: /Show/ })).toBeNull();
  own.rerender(row("owner", true, `${content}\nfifth`));
  expect(
    await screen.findByRole("button", { name: "Show less" }),
  ).toHaveAttribute("aria-expanded", "true");
});

it("offers Show less on open text that wraps past the brief's lines", () => {
  const sheet = document.createElement("style");
  sheet.textContent = `.${styles.plainText} { line-height: 21px; }`;
  document.head.append(sheet);
  const height = (lines: number) => {
    for (const box of ["scrollHeight", "clientHeight"] as const)
      vi.spyOn(HTMLElement.prototype, box, "get").mockImplementation(function (
        this: HTMLElement,
      ) {
        return this.className === styles.plainText ? lines * 21 : 0;
      });
  };
  try {
    // Past the depth limit: three lines of text, and the last one wraps.
    const content = `Plain brief [^1]\n\n[^1]: ${"- ".repeat(5_000)}x`;
    height(4);
    render(row("owner", true, content));
    expect(screen.getByText(/^Plain brief/).className).toBe(styles.plainText);
    expect(screen.queryByRole("button", { name: /Show/ })).toBeNull();
    cleanup();
    height(43);
    render(row("owner", true, content));
    fireEvent.click(screen.getByRole("button", { name: "Show less" }));
    expect(screen.getByRole("button", { name: "Show more" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    cleanup();
    // Expanded by the reader and scrolled away, it comes back expanded.
    const kept = new Map([["root", { toggled: true, wasLatest: false }]]);
    render(
      <DetailsMessage
        messageId="root"
        kept={kept}
        preview={<div className={styles.plainText}>{content}</div>}
      />,
    );
    expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  } finally {
    sheet.remove();
  }
});

it("offers Show less on open text that a narrower pane wraps past the brief's lines", () => {
  const sheet = document.createElement("style");
  sheet.textContent = `.${styles.plainText} { line-height: 21px; }`;
  document.head.append(sheet);
  let lines = 1;
  for (const box of ["scrollHeight", "clientHeight"] as const)
    vi.spyOn(HTMLElement.prototype, box, "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.className === styles.plainText ? lines * 21 : 0;
    });
  // The observers of the details body, which the pane's width resizes.
  const resized = new Set<() => void>();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private callback: () => void) {}
      observe(target: Element) {
        if (target.className === styles.detailsBody) resized.add(this.callback);
      }
      unobserve() {}
      disconnect() {
        resized.delete(this.callback);
      }
    },
  );
  try {
    // Past the depth limit: one line of text, at a wide width.
    render(row("owner", true, `${">".repeat(101)} x`));
    expect(screen.getByText(/^>+ x/).className).toBe(styles.plainText);
    expect(screen.queryByRole("button", { name: /Show/ })).toBeNull();
    // The pane narrows, and the text wraps to 5 lines.
    lines = 5;
    act(() => {
      for (const callback of resized) callback();
    });
    expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  } finally {
    sheet.remove();
    vi.unstubAllGlobals();
  }
});

/** A plugin registry that can change while rows are on screen. */
function policies(...initial: DetailsPolicy[]) {
  const contributed = (list: DetailsPolicy[]) =>
    list.map((entry) => ({
      ...entry,
      key: entry.id,
      pluginId: "fixture",
      revision: "1",
    }));
  let entries = contributed(initial);
  const listeners = new Set<() => void>();
  return {
    snapshot: () => entries,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(...next: DetailsPolicy[]) {
      entries = contributed(next);
      for (const listener of listeners) listener();
    },
  };
}
const policy = (
  opensByDefault: DetailsPolicy["opensByDefault"],
  id = "policy",
): DetailsPolicy => ({ id, title: "Policy", opensByDefault });
const solo = policy((_, { conversationKind }) =>
  conversationKind === "solo" ? true : undefined,
);
const policyRow = (
  registry: ReturnType<typeof policies> | undefined,
  conversationKind: ConversationKind | undefined,
  latest = false,
) => (
  <MessageRow
    row={{
      id: "root",
      channelId: "channel",
      authorId: "agent",
      audience: "details",
      content: long,
      createdAt: 1,
      mentions: [],
      participants: [],
      attachments: [],
      reactions: [],
      replyCount: 0,
    }}
    profile={{ name: "Quinn", isAgent: true }}
    session={session("owner")}
    viewer="other"
    latest={latest}
    conversationKind={conversationKind}
    {...(registry
      ? {
          extensions: {
            tools: policies() as never,
            inline: policies() as never,
            detailsPolicies: registry,
          },
        }
      : {})}
    stackPrevious
    media={(url) => url}
    onOpenLink={() => false}
    day={false}
    retry={undefined}
  />
);
const shown = () =>
  screen.getByRole("button", { name: /^Show (more|less)$/ }).textContent;

it("opens a details row a plugin policy opens, with a frozen copy of the row", () => {
  const opensByDefault = vi.fn(solo.opensByDefault);
  render(policyRow(policies(policy(opensByDefault)), "solo"));
  expect(shown()).toBe("Show less");
  expect(opensByDefault).toHaveBeenCalledWith(
    expect.objectContaining({ id: "root", audience: "details" }),
    { conversationKind: "solo", isLatest: false },
  );
  const [message] = opensByDefault.mock.calls[0] ?? [];
  expect(Object.isFrozen(message)).toBe(true);
  expect(Object.isFrozen(message?.attachments)).toBe(true);
  cleanup();
  render(policyRow(policies(solo), "channel"));
  expect(shown()).toBe("Show more");
  cleanup();
  // Outside a conversation, such as media review, no policy is asked.
  const always = vi.fn(() => true as const);
  render(policyRow(policies(policy(always)), undefined));
  expect(shown()).toBe("Show more");
  expect(always).not.toHaveBeenCalled();
  cleanup();
  render(policyRow(undefined, "solo"));
  expect(shown()).toBe("Show more");
});

it("opens a details row when any policy says to, and warns once for a policy that throws", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const broken = policy(() => {
    throw new Error("broken");
  }, "broken");
  const other = policy(() => false as never, "other");
  const registry = policies(broken, other);
  const view = render(policyRow(registry, "solo"));
  view.rerender(policyRow(registry, "solo", true));
  expect(shown()).toBe("Show more");
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith(
    "Details policy broken failed",
    expect.any(Error),
  );
  act(() => registry.set(broken, other, solo));
  expect(shown()).toBe("Show less");
});

it("shows a row as Buzz does when it can't be copied for policies", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const always = vi.fn(() => true as const);
  render(
    <DetailsMessage
      messageId="uncopyable"
      message={{ id: "uncopyable", content: long, open: () => {} } as never}
      policies={policies(policy(always))}
      conversationKind="solo"
      preview={
        <div>
          <p>Findings brief</p>
          <p>More of the findings follow.</p>
        </div>
      }
    />,
  );
  expect(shown()).toBe("Show more");
  expect(always).not.toHaveBeenCalled();
  expect(warn).toHaveBeenCalledTimes(1);
});

it("keeps a details row a policy opened open when the policy stops answering, until the reader folds it", () => {
  const latest = policy((_, { isLatest }) => (isLatest ? true : undefined));
  const registry = policies(latest);
  const view = render(policyRow(registry, "solo", true));
  expect(shown()).toBe("Show less");
  // A newer message never folds the one being read.
  view.rerender(policyRow(registry, "solo", false));
  expect(shown()).toBe("Show less");
  act(() => registry.set());
  expect(shown()).toBe("Show less");
  // The reader's own choice wins over a policy.
  act(() => registry.set(solo));
  fireEvent.click(screen.getByRole("button", { name: "Show less" }));
  expect(shown()).toBe("Show more");
});

it("opens a details row when a policy arrives after it shows", () => {
  const registry = policies();
  render(policyRow(registry, "solo"));
  expect(shown()).toBe("Show more");
  act(() => registry.set(solo));
  expect(shown()).toBe("Show less");
});

it("comes back open when a list remounts a row a policy opened, and reports it as opening on its own", () => {
  const kept = new Map<string, DetailsState>();
  const registry = policies(solo);
  const onAutoOpen = vi.fn();
  const row = () => (
    <DetailsMessage
      messageId="root"
      kept={kept}
      message={{ id: "root" } as never}
      policies={registry}
      conversationKind="solo"
      onAutoOpen={onAutoOpen}
      preview={
        <div>
          <p>Findings brief</p>
          <p>More of the findings follow.</p>
        </div>
      }
    />
  );
  render(row()).unmount();
  expect(kept.get("root")).toEqual({
    toggled: undefined,
    wasLatest: false,
    policyOpened: true,
  });
  expect(onAutoOpen).toHaveBeenCalledWith("root");
  act(() => registry.set());
  render(row());
  expect(shown()).toBe("Show less");
});
