// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { AgentsContext } from "./react";
import type { Agents } from "./service";
import { ActivityTranscript, TranscriptFocus } from "./ActivityTranscript";
import { PaneShownScope } from "../panels/pane-shown";
import { readerInputs } from "../profiles/target";
import type { ToolItem, TranscriptTurn } from "./activity-transcript";
import { activityTranscript, promptSections } from "./activity-transcript";
import { withSessionPrompts } from "./session-prompts";
import { RESUMED_PROMPT } from "../../buzz-mcp/prompt";
import { eventBody } from "../agent-harness/turn-records";
import { codexTurns } from "../../bundled/codex/transcript";
import { restoreRecordedTools } from "../../bundled/codex/recorded-tools";
import {
  clockPreference,
  setClockPreference,
} from "../../shared/clock-preference";
import { formatTime } from "../../shared/datetime";

afterEach(cleanup);

it.each([
  ["completed", "Completed"],
  ["failed", "Failed"],
  ["terminated", "Failed"],
  ["cancelled", "Stopped"],
  ["future-outcome", "Status unknown"],
])("shows the remote turn outcome %s in the Activity tab", (outcome, label) => {
  const at = new Date("2026-11-04T12:00:00Z");
  const transcript = activityTranscript(
    [
      {
        id: "remote",
        agent: "a".repeat(64),
        receivedAt: at.getTime(),
        plaintext: JSON.stringify({
          kind: "turn_completed",
          turnId: "task",
          timestamp: at.toISOString(),
          payload: { outcome },
        }),
      },
    ],
    { agent: "a".repeat(64) },
  );
  render(
    <ActivityTranscript
      transcript={transcript}
      agentName="Remote helper"
      state={() => "ended"}
    />,
  );
  expect(screen.getByText(label, { exact: true })).toBeVisible();
  if (label === "Failed")
    expect(screen.getByText(label).closest("header")).toHaveAttribute(
      "data-status",
      "failed",
    );
});

it.each([
  ["failed", "Failed"],
  ["terminated", "Terminated"],
])("shows %s script status before opening its output", (status, label) => {
  const turns = codexTurns(
    [
      {
        id: "t",
        status: "completed",
        error: null,
        startedAt: 1,
        completedAt: 2,
        items: [],
      },
    ],
    { channelId: "channel" },
  );
  turns[0]?.items.push({
    id: "script",
    toolCallId: "script",
    at: 1000,
    type: "tool",
    title: "exec",
    kind: "execute",
    status,
    input: "throw new Error('failed')",
    output: `Script ${status}\nOutput:\nError`,
    paths: [],
    diffs: [],
    truncated: false,
  });
  render(
    <ActivityTranscript
      transcript={{ turns }}
      agentName="Sol"
      state={() => "ended"}
    />,
  );
  expect(screen.getByText(label, { exact: true })).toBeVisible();
  expect(
    screen.getByText("exec", { exact: true }).closest("details"),
  ).not.toHaveAttribute("open");
});

it("shows the recorded tool name, shows each tool call, and keeps script text intact without raw details", async () => {
  const turns = codexTurns(
    [
      {
        id: "t",
        status: "completed",
        error: null,
        startedAt: 1,
        completedAt: 2,
        items: [],
      },
    ],
    { channelId: "channel" },
  );
  const script =
    "text(await tools.buzz__channels({all:true}));\ntext(await tools.clock__curr_time({}));";
  restoreRecordedTools(
    turns,
    [
      { type: "event_msg", payload: { type: "task_started", turn_id: "t" } },
      {
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          call_id: "script",
          name: "exec",
          input: script,
        },
      },
      {
        type: "response_item",
        payload: {
          type: "custom_tool_call_output",
          call_id: "script",
          output: [
            {
              type: "input_text",
              text: "Script completed\nOutput:\nchannel list",
            },
          ],
        },
      },
    ]
      .map((record) => JSON.stringify(record))
      .join("\n"),
  );
  const user = userEvent.setup();
  render(
    <ActivityTranscript
      transcript={{ turns }}
      agentName="Sol"
      state={() => "ended"}
    />,
  );
  await user.click(screen.getByText("exec", { exact: true }));
  const channels = screen.getByText("tools.buzz__channels", { exact: true });
  expect(channels).toBeVisible();
  expect(
    screen.getByText("tools.clock__curr_time", { exact: true }),
  ).toBeVisible();
  expect(channels.closest("pre")?.textContent).toBe(script);
  expect(
    screen.getByText(/^Script completed Output: channel list$/),
  ).toBeVisible();
  expect(screen.queryByText("Raw details")).not.toBeInTheDocument();
});

it("shows a failed nested call on the collapsed script while preserving the script's status", async () => {
  const turns = codexTurns(
    [
      {
        id: "t",
        status: "completed",
        error: null,
        startedAt: 1,
        completedAt: 2,
        items: [
          {
            type: "commandExecution",
            id: "failed",
            command: "false",
            status: "failed",
            aggregatedOutput: "exit 1",
          },
        ],
      },
    ],
    { channelId: "channel" },
  );
  const turn = turns[0];
  const failed = turn?.items[0];
  if (!turn || failed?.type !== "tool") throw new Error("Missing failed tool");
  turn.items = [
    {
      ...failed,
      id: "script",
      toolCallId: "script",
      title: "exec",
      status: "completed",
      children: [failed],
    },
  ];
  render(
    <ActivityTranscript
      transcript={{ turns }}
      agentName="Sol"
      state={() => "ended"}
    />,
  );
  expect(screen.getByText("· 1 failed call")).toBeVisible();
  const script = screen.getByText("exec", { exact: true }).closest("details");
  expect(script).not.toHaveAttribute("open");
  expect(script).toHaveAttribute("data-status", "completed");
  await userEvent.click(screen.getByText("exec", { exact: true }));
  // The script and its nested call each carry their own time.
  expect(script?.querySelectorAll("time")).toHaveLength(2);
  expect(script?.parentElement?.querySelectorAll("time")).toHaveLength(2);
});

it("discloses tool arguments and results without raw details, including a posted send", async () => {
  const turns = codexTurns(
    [
      {
        id: "t",
        status: "completed",
        error: null,
        startedAt: 1,
        completedAt: 2,
        items: [
          {
            type: "dynamicToolCall",
            id: "read",
            namespace: "buzz",
            tool: "read",
            arguments: { limit: 2 },
            status: "completed",
            contentItems: [{ type: "inputText", text: "two messages" }],
            success: true,
          },
          {
            type: "dynamicToolCall",
            id: "send",
            namespace: "buzz",
            tool: "send",
            arguments: { text: "Done" },
            status: "completed",
            contentItems: [{ type: "inputText", text: "sent" }],
            success: true,
          },
        ],
      },
    ],
    { channelId: "channel" },
  );
  const user = userEvent.setup();
  render(
    <ActivityTranscript
      transcript={{ turns }}
      agentName="Sol"
      state={() => "ended"}
    />,
  );
  // A Buzz tool reads by its title; opened, it also gives the name as sent.
  const tool = screen.getByText("Read messages").closest("details");
  expect(tool).not.toHaveAttribute("open");
  await user.click(screen.getByText("Read messages"));
  expect(tool).toHaveAttribute("open");
  expect(screen.getByText("buzz.read", { selector: "pre" })).toBeVisible();
  expect(screen.getByText('{ "limit": 2 }')).toBeVisible();
  expect(screen.getByText("two messages")).toBeVisible();
  expect(screen.getByText("Done")).toBeVisible();
  expect(screen.queryByText("Raw details")).not.toBeInTheDocument();
});

it("renders thought formatting and keeps entry times available, except the prompt", async () => {
  const at = Date.UTC(2026, 9, 20, 20, 1, 28);
  const { container } = render(
    <ActivityTranscript
      transcript={{
        turns: [
          {
            turnId: "t",
            startedAt: at,
            endedAt: at + 9000,
            threadRootId: null,
            config: [],
            items: [
              { id: "prompt", at, type: "prompt", text: "hi", sections: [] },
              {
                id: "thought",
                at: at + 3000,
                type: "thought",
                text: "**Inspecting the bootstrap script**\n\nChecking **formatting**.",
              },
              { id: "reply", at: at + 70_000, type: "message", text: "done" },
            ],
          } as never,
        ],
      }}
      agentName="Sol"
      state={() => "ended"}
    />,
  );
  await userEvent.click(screen.getByText("Inspecting the bootstrap script"));
  expect(screen.getByText("formatting", { selector: "strong" }).tagName).toBe(
    "STRONG",
  );
  expect(container.querySelectorAll("time")).toHaveLength(3);
  expect(
    screen
      .getByText("Thought", {
        selector: "summary span",
      })
      .closest("details")
      ?.querySelector("time")
      ?.getAttribute("title"),
  ).toContain("2026");
  expect(
    screen
      .getByText("done")
      .closest('[data-type="message"]')
      ?.querySelector("time")
      ?.getAttribute("title"),
  ).toContain("2026");
});

it("updates mounted transcript clocks while keeping elapsed time and navigation", () => {
  const previous = { ...clockPreference() };
  const at = new Date(2026, 9, 20, 14, 1, 28).getTime();
  const openConversation = vi.fn();
  setClockPreference({ hourCycle: "h12", seconds: false });
  try {
    const { container } = render(
      <ActivityTranscript
        transcript={{
          turns: [
            {
              turnId: "clock",
              triggeringEventIds: [],
              newSession: false,
              partial: false,
              startedAt: at,
              endedAt: at + 9000,
              channelId: "channel",
              threadRootId: null,
              config: [],
              items: [
                {
                  id: "thought",
                  at: at + 3000,
                  type: "thought",
                  text: "Checking the clock",
                },
              ],
            },
          ],
        }}
        agentName="Sol"
        state={() => "ended"}
        openConversation={openConversation}
      />,
    );
    const clocks = Array.from(container.querySelectorAll("time"));
    expect(clocks).toHaveLength(2);
    const before = clocks.map((clock) => clock.textContent);
    act(() => setClockPreference({ hourCycle: "h23", seconds: true }));
    expect(clocks.map((clock) => clock.textContent)).toEqual([
      formatTime((at + 9000) / 1000),
      formatTime((at + 3000) / 1000),
    ]);
    expect(clocks.map((clock) => clock.textContent)).not.toEqual(before);
    expect(container.querySelector("header")).toHaveTextContent("9.0s");
    fireEvent.click(screen.getByRole("button", { name: "Channel" }));
    expect(openConversation).toHaveBeenCalledWith("channel", undefined);
  } finally {
    act(() => setClockPreference(previous));
  }
});

it("shows no time for an entry with a zero, non-finite or invalid time", async () => {
  const { container } = render(
    <ActivityTranscript
      transcript={{
        turns: [
          {
            turnId: "t",
            startedAt: 0,
            endedAt: 0,
            threadRootId: null,
            config: [],
            items: [
              { id: "zero", at: 0, type: "thought", text: "a" },
              { id: "inf", at: Infinity, type: "thought", text: "b" },
              { id: "nan", at: NaN, type: "message", text: "c" },
              {
                id: "script",
                at: 0,
                type: "tool",
                title: "exec",
                status: "completed",
                paths: [],
                diffs: [],
                children: [
                  { id: "child", at: 1e20, type: "message", text: "d" },
                ],
              },
            ],
          } as never,
        ],
      }}
      agentName="Sol"
      state={() => "ended"}
    />,
  );
  await userEvent.click(screen.getByText("exec", { exact: true }));
  expect(screen.getByText("d")).toBeVisible();
  expect(container.querySelectorAll("time")).toHaveLength(0);
});

it.each([
  ["ended", 2000, undefined, undefined, "Completed"],
  ["working", undefined, undefined, undefined, "Working"],
  ["working", undefined, "ended", undefined, "Completed"],
  ["working", undefined, "error", undefined, "Failed"],
  ["working", undefined, "stopped", undefined, "Stopped"],
  ["working", undefined, "unknown", undefined, "Status unknown"],
  ["ended", 2000, undefined, "Command failed", "Failed"],
  ["unknown", undefined, undefined, undefined, "Status unknown"],
] as const)(
  "shows only the turn status for %s/%s/%s/%s",
  (state, endedAt, outcome, error, label) => {
    const turn = {
      turnId: "status",
      startedAt: 1000,
      endedAt,
      outcome,
      error,
      channelId: "channel",
      threadRootId: "a".repeat(64),
      config: ["gpt-6"],
      source: "heartbeat",
      stopReason: "stop",
      items: [],
    } as unknown as TranscriptTurn;
    const { container } = render(
      <ActivityTranscript
        transcript={{ turns: [turn] }}
        agentName="Agent"
        state={() => state}
      />,
    );
    if (label === "Working") {
      expect(screen.getAllByText("Working")).toHaveLength(1);
      expect(container.querySelector("header time")).toBeNull();
    } else {
      expect(screen.queryByText("Working")).not.toBeInTheDocument();
      expect(container.querySelector("header")).toHaveTextContent(label);
      expect(container.querySelector("header time") !== null).toBe(!!endedAt);
    }
  },
);

it("opens at the latest turn and follows new ones until the reader scrolls up", () => {
  const turn = (id: string, at: number): TranscriptTurn => ({
    turnId: id,
    channelId: "channel",
    threadRootId: null,
    triggeringEventIds: [],
    newSession: false,
    config: [],
    startedAt: at,
    endedAt: at + 1000,
    partial: false,
    items: [],
  });
  let height = 1000;
  const scrolling = () => {
    const view = document.createElement("div");
    view.style.overflowY = "auto";
    Object.defineProperty(view, "scrollHeight", { get: () => height });
    Object.defineProperty(view, "clientHeight", { get: () => 200 });
    return document.body.appendChild(view);
  };
  const view = scrolling();
  const show = (turns: TranscriptTurn[], follow?: boolean) => (
    <ActivityTranscript
      transcript={{ turns }}
      agentName="Sol"
      state={() => "ended"}
      {...(follow === undefined ? {} : { follow })}
    />
  );
  const { rerender, unmount } = render(show([turn("a", 1)]), {
    container: view,
  });
  expect(view.scrollTop).toBe(1000);
  height = 1400;
  rerender(show([turn("a", 1), turn("b", 2)]));
  expect(view.scrollTop).toBe(1400);
  view.scrollTop = 100;
  fireEvent.scroll(view);
  height = 1800;
  rerender(show([turn("a", 1), turn("b", 2), turn("c", 3)]));
  expect(view.scrollTop).toBe(100);
  unmount();
  const shared = scrolling();
  render(show([turn("a", 1)], false), { container: shared });
  expect(shared.scrollTop).toBe(0);
  view.remove();
  shared.remove();
});

it.each([
  {
    situation: "when the partial transcript fits",
    resized: false,
    fits: true,
    expectedTop: 90,
  },
  {
    situation: "when the viewport grows to fit after scrolling up",
    resized: true,
    fits: true,
    expectedTop: 90,
  },
  {
    situation: "when native restoration scroll fires inside the follow margin",
    resized: false,
    fits: false,
    expectedTop: 205,
  },
])(
  "keeps the open disclosure and its viewport $situation",
  async ({ fits, resized, expectedTop }) => {
    const item = (id: string, text: string) => ({
      id,
      text,
      type: "thought" as const,
      at: 1,
    });
    const turn: TranscriptTurn = {
      turnId: "ongoing",
      channelId: null,
      threadRootId: null,
      triggeringEventIds: [],
      newSession: false,
      config: [],
      startedAt: 1,
      partial: false,
      items: [
        item("first", "First"),
        item("middle", "Middle\n\nDetails"),
        item("last", "Last"),
      ],
    };
    const older = item("history", "Older");
    const newer = item("live", "Newer");
    const view = document.body.appendChild(document.createElement("div"));
    view.style.overflowY = "auto";
    const prependHeight = () =>
      view.querySelector('[data-entry="item:history"]') ? 150 : 0;
    let viewportHeight = resized ? 35 : 150;
    const rowLengths = fits ? [20, 50, 20] : [80, 140, 100];
    const contentHeight = fits ? 90 : 320;
    const naturalHeight = () =>
      contentHeight +
      prependHeight() -
      (view.querySelector('[data-entry="item:last"]') ? 0 : 100) +
      (view.querySelector('[data-entry="item:live"]') ? 120 : 0);
    Object.defineProperty(view, "clientHeight", { get: () => viewportHeight });
    Object.defineProperty(view, "scrollHeight", {
      get: () => Math.max(viewportHeight, naturalHeight()),
    });
    let scrollTop = 0;
    Object.defineProperty(view, "scrollTop", {
      get: () => scrollTop,
      set: (desired: number) => {
        scrollTop = Math.min(
          Math.max(0, desired),
          view.scrollHeight - viewportHeight,
        );
      },
    });
    const canonicalItems = !fits ? turn.items.slice(0, -1) : turn.items;
    const show = (history: boolean, live = false) => (
      <ActivityTranscript
        transcript={{
          ...(!history && { partial: true }),
          turns: [
            history
              ? {
                  ...turn,
                  items: live
                    ? [older, ...canonicalItems, newer]
                    : [older, ...canonicalItems],
                }
              : turn,
          ],
        }}
        agentName="Agent"
        state={() => "working"}
      />
    );
    try {
      const { rerender } = render(show(false), { container: view });
      const timeline = view.firstElementChild;
      const renderedTurn = timeline?.lastElementChild;
      if (!timeline || !renderedTurn)
        throw new Error("Missing transcript turn");
      Object.defineProperty(renderedTurn, "getBoundingClientRect", {
        value: () => new DOMRect(0, -scrollTop, 100, naturalHeight()),
      });
      const rowStarts = [0, rowLengths[0] ?? 0, fits ? 70 : 220];
      for (const [index, entry] of [
        ...renderedTurn.querySelectorAll("[data-entry]"),
      ].entries()) {
        Object.defineProperty(entry, "getBoundingClientRect", {
          value: () =>
            new DOMRect(
              0,
              (rowStarts[index] ?? 0) + prependHeight() - scrollTop,
              100,
              rowLengths[index],
            ),
        });
      }
      const summary = screen.getByText("Middle");
      await userEvent.click(summary);
      expect(screen.getByText("Details")).toBeVisible();
      if (resized) {
        view.scrollTop = 0;
        fireEvent.scroll(view);
        viewportHeight = 150;
      }
      if (!fits) {
        view.scrollTop = 95;
        fireEvent.scroll(view);
        view.scrollTop = 55;
      }

      rerender(show(true));
      expect(view.scrollTop).toBe(expectedTop);
      expect(screen.getByText("Thought", { selector: "summary span" })).toBe(
        summary,
      );
      expect(screen.getByText("Details")).toBeVisible();
      if (!fits) {
        view.dispatchEvent(new Event("scroll"));
        rerender(show(true, true));
        expect(view.scrollTop).toBe(expectedTop);
      }
    } finally {
      view.remove();
    }
  },
);

it.each([
  { promptHeight: 40, expectedAnchor: "item:reading" },
  { promptHeight: 200, expectedAnchor: "turn:reading" },
])(
  "holds $expectedAnchor when the session prompt moves to an older turn",
  ({ promptHeight, expectedAnchor }) => {
    const turn = (id: string, startedAt: number) =>
      ({
        turnId: id,
        startedAt,
        sessionId: "s",
        channelId: null,
        threadRootId: null,
        triggeringEventIds: [],
        newSession: false,
        config: [],
        partial: false,
        items: [{ type: "thought", id, at: startedAt, text: id }],
      }) satisfies TranscriptTurn;
    const reading = turn("reading", 2);
    const show = (history: boolean) => (
      <ActivityTranscript
        agentName="Agent"
        state={() => "ended"}
        transcript={{
          ...(!history && { partial: true }),
          turns: withSessionPrompts(
            history ? [turn("older", 1), reading] : [reading],
            () => [{ label: "base", text: "Instructions" }],
          ),
        }}
      />
    );
    const view = document.body.appendChild(document.createElement("div"));
    view.style.overflowY = "auto";
    Object.defineProperty(view, "clientHeight", { value: 150 });
    const loaded = () => !!view.querySelector('[data-entry="turn:older"]');
    Object.defineProperty(view, "scrollHeight", {
      get: () => (loaded() ? 700 : 500),
    });
    try {
      const { rerender } = render(show(false), { container: view });
      const entry = (id: string) => {
        const el = view.querySelector<HTMLElement>(`[data-entry="${id}"]`);
        if (!el) throw new Error(`Missing entry ${id}`);
        return el;
      };
      const rect = (top: number, height: number) =>
        new DOMRect(0, top - view.scrollTop, 100, height);
      const prompt = entry("item:s:system-prompt");
      prompt.getBoundingClientRect = () => rect(20, promptHeight);
      entry("turn:reading").getBoundingClientRect = () =>
        rect(loaded() ? 340 : 0, 360);
      entry("item:reading").getBoundingClientRect = () =>
        rect(loaded() ? 360 : 20 + promptHeight, 130);
      view.scrollTop = 25;
      fireEvent.scroll(view);
      const anchor = entry(expectedAnchor);
      const offset = anchor.getBoundingClientRect().top;
      rerender(show(true));
      expect(entry("item:s:system-prompt").closest("article")).toBe(
        entry("turn:older"),
      );
      expect(entry(expectedAnchor)).toBe(anchor);
      expect(anchor.getBoundingClientRect().top).toBe(offset);
    } finally {
      view.remove();
    }
  },
);

it("shows the turn a message began, its prompt open, instead of the latest, once", async () => {
  const id = (n: number) => String(n).repeat(64);
  // A retry asks the same message again, so `event` can repeat.
  const turn = (n: number, event = n): TranscriptTurn => ({
    turnId: `t${n}`,
    channelId: "channel",
    threadRootId: null,
    triggeringEventIds: [],
    newSession: false,
    config: [],
    startedAt: n,
    endedAt: n + 1000,
    partial: false,
    items: [
      {
        id: `p${n}`,
        at: n,
        type: "prompt",
        text: `Prompt ${n}`,
        sections: [
          { tag: "context", body: "Scope: thread" },
          {
            tag: "buzz-event",
            body: eventBody({
              id: id(event),
              pubkey: "a".repeat(64),
              kind: 9,
              created_at: event,
              content: `Prompt ${n}`,
              tags: [],
            }),
          },
        ],
        steer: false,
      },
    ],
  });
  const view = document.createElement("div");
  view.style.overflowY = "auto";
  Object.defineProperty(view, "scrollHeight", { get: () => 1000 });
  document.body.appendChild(view);
  const shown: string[] = [];
  const margins: string[] = [];
  Element.prototype.scrollIntoView = function (this: HTMLElement) {
    if (this.dataset.entry === "item:m6") {
      expect(
        this.querySelector("[data-arrival-surface][data-arrived]"),
      ).not.toBeNull();
      expect(this).toHaveTextContent("Details of the linked reply");
    }
    shown.push(this.dataset.entry ?? "");
    margins.push(this.style.scrollMarginBlockStart);
  };
  const done = vi.fn();
  // The panel's sticky header, 40px tall.
  const header = (node: HTMLDivElement | null) => {
    if (node) Object.defineProperty(node, "offsetHeight", { value: 40 });
  };
  const show = (turns: TranscriptTurn[], events: string[], partial = false) => (
    <TranscriptFocus.Provider value={{ events, inputs: readerInputs(), done }}>
      <div data-transcript>
        <div data-transcript-header ref={header} />
        <ActivityTranscript
          transcript={{ turns, ...(partial && { partial: true }) }}
          agentName="Sol"
          state={() => "ended"}
        />
      </div>
    </TranscriptFocus.Provider>
  );
  try {
    // Not loaded yet: it opens at the latest and waits.
    const { rerender } = render(show([turn(1)], ["reply", id(2)]), {
      container: view,
    });
    expect(view.scrollTop).toBe(1000);
    expect(done).not.toHaveBeenCalled();
    // Focus the menu put back on its trigger, outside the panel, is not the
    // reader's own move.
    const trigger = document.body.appendChild(document.createElement("button"));
    trigger.focus();
    rerender(show([turn(1), turn(2), turn(3)], ["reply", id(2)], true));
    expect(done).not.toHaveBeenCalled();
    expect(shown).toEqual([]);
    rerender(show([turn(1), turn(2), turn(3)], ["reply", id(2)]));
    expect(shown).toEqual(["item:p2"]);
    // It starts below the sticky header, with room for its focus ring, and
    // keeps no margin afterwards.
    expect(margins).toEqual(["calc(40px + var(--space-2))"]);
    expect(
      view.querySelector<HTMLElement>('[data-entry="item:p2"]')?.style
        .scrollMarginBlockStart,
    ).toBe("");
    expect(done).toHaveBeenCalledOnce();
    const prompt = screen.getByText("Prompt 2", { selector: "p" });
    const promptSurface = prompt.closest<HTMLElement>("[data-arrival-surface]");
    if (!promptSurface) throw new Error("Missing promptSurface");
    expect(promptSurface).toHaveAttribute("data-arrived");
    expect(view.querySelectorAll("[data-arrived]")).toHaveLength(1);
    // Keyboard focus follows it, after the panel's own handoff, without opening nested Prompt context.
    const promptEntry = prompt.closest<HTMLDetailsElement>(
      '[data-entry="item:p2"]',
    );
    expect(promptEntry).toHaveProperty("open", true);
    expect(promptEntry?.querySelector("details")).toHaveProperty("open", false);
    await act(() => new Promise(requestAnimationFrame));
    expect(promptEntry?.querySelector(":scope > summary")).toHaveFocus();
    trigger.remove();
    // Once shown, the mark is gone, so the transcript shown again (a hidden
    // pane reopened) does not replay it.
    fireEvent.animationEnd(promptSurface);
    expect(view.querySelectorAll("[data-arrived]")).toHaveLength(0);
    // New turns no longer pull it to the latest.
    view.scrollTop = 0;
    rerender(show([turn(1), turn(2), turn(3), turn(4)], ["reply", id(2)]));
    expect(view.scrollTop).toBe(0);
    // A retried request shows its latest attempt, the one that answered.
    // Focus the reader has since moved elsewhere stays there.
    const retried = show([turn(1), turn(2), turn(5, 2)], ["retry", id(2)]);
    const elsewhere = document.body.appendChild(
      document.createElement("button"),
    );
    fireEvent.pointerDown(elsewhere);
    elsewhere.focus();
    rerender(retried);
    expect(shown.at(-1)).toBe("item:p5");
    await act(() => new Promise(requestAnimationFrame));
    expect(elsewhere).toHaveFocus();
    elsewhere.remove();
    // A reply lands on itself before the prompt it answered, its bubble
    // marked.
    const replied = turn(6);
    rerender(
      show(
        [
          turn(1),
          {
            ...replied,
            items: [
              ...replied.items,
              {
                id: "m6",
                at: 7,
                type: "message",
                text: "Reply 6\n\nDetails of the linked reply",
                messageId: "reply",
              },
            ],
          },
        ],
        ["reply", id(6)],
      ),
    );
    expect(shown.at(-1)).toBe("item:m6");
    expect(
      screen
        .getByText("Reply 6", { selector: "p" })
        .closest("[data-arrival-surface]"),
    ).toHaveAttribute("data-arrived");
    expect(view.querySelectorAll("[data-arrived]")).toHaveLength(1);
    // A reply a script sent lands on the call that ran it.
    const scripted = turn(7);
    rerender(
      show(
        [
          {
            ...scripted,
            items: [
              ...scripted.items,
              {
                id: "x7",
                at: 8,
                type: "tool",
                toolCallId: "x7",
                title: "exec",
                kind: "execute",
                status: "completed",
                input: "",
                output: "",
                diffs: [],
                paths: [],
                truncated: false,
                children: [
                  {
                    id: "s7",
                    at: 9,
                    type: "message",
                    text: "Reply 7",
                    posted: true,
                    messageId: id(8),
                  },
                ],
              },
            ],
          },
        ],
        [id(8), id(7)],
      ),
    );
    expect(shown.at(-1)).toBe("item:x7");
    // The call itself is marked, not the reply recorded inside it.
    const call = view.querySelector('details[data-entry="item:x7"]');
    expect(call).toHaveProperty("open", true);
    expect(call?.querySelector(":scope > summary")).toHaveAttribute(
      "data-arrived",
    );
    expect(view.querySelectorAll("[data-arrived]")).toHaveLength(1);
  } finally {
    // jsdom has no scrollIntoView of its own.
    Reflect.deleteProperty(Element.prototype, "scrollIntoView");
    view.remove();
  }
});

it("divides sessions, and shows each one's prompt once at its top", async () => {
  const turn = (
    turnId: string,
    sessionId: string,
    newSession: boolean,
  ): TranscriptTurn => ({
    turnId,
    channelId: "channel",
    threadRootId: null,
    triggeringEventIds: [],
    sessionId,
    newSession,
    config: [],
    startedAt: 1,
    endedAt: 2,
    partial: false,
    items: [],
  });
  const turns = withSessionPrompts(
    [turn("1", "old", false), turn("2", "new", true), turn("3", "new", false)],
    (session) =>
      session === "new"
        ? [
            {
              label: "",
              text: "<agent-instructions>\nBe kind\n</agent-instructions>",
            },
          ]
        : undefined,
  );
  render(
    <ActivityTranscript
      transcript={{ turns }}
      agentName="Agent"
      state={() => "ended"}
    />,
  );
  expect(
    screen
      .getAllByText(/^(New session|Session continued)/)
      .map((line) => line.textContent),
  ).toEqual(["Session continued; earlier turns not shown", "New session"]);
  expect(screen.getAllByText(/System prompt/)).toHaveLength(1);
  expect(screen.queryByText("Agent instructions")).not.toBeInTheDocument();
  await userEvent.click(screen.getByText(/System prompt/));
  expect(screen.getByText("Agent instructions")).toBeVisible();
});

it("keeps the conversation readable while disclosing work and showing the current step", async () => {
  const at = Date.UTC(2026, 10, 2, 17);
  const turn: TranscriptTurn = {
    turnId: "turn",
    channelId: null,
    threadRootId: null,
    triggeringEventIds: [],
    newSession: false,
    config: [],
    startedAt: at,
    partial: false,
    items: [
      {
        id: "prompt",
        at,
        type: "prompt",
        text: "Fix the preview",
        sections: [],
        steer: false,
      },
      { id: "thought", at, type: "thought", text: "Inspecting the renderer" },
      {
        id: "tool",
        at,
        type: "tool",
        toolCallId: "tool",
        title: "Read renderer",
        kind: "read",
        status: "completed",
        input: "renderer.tsx",
        output: "source",
        paths: [],
        diffs: [],
        truncated: false,
      },
      { id: "reply", at, type: "message", text: "Found the layout problem" },
      { id: "latest", at, type: "thought", text: "Applying the fix" },
    ],
  };
  const user = userEvent.setup();
  render(
    <ActivityTranscript
      transcript={{ turns: [turn] }}
      agentName="Sol"
      state={() => "working"}
    />,
  );
  expect(screen.getByText("Fix the preview")).toBeVisible();
  expect(screen.getByText("Found the layout problem")).toBeVisible();
  expect(
    screen
      .getAllByText("Applying the fix")
      .some((element) => !element.closest("[hidden]")),
  ).toBe(true);
  expect(
    screen.getByText("Inspecting the renderer", { selector: "summary span" }),
  ).toBeVisible();
  expect(screen.getByText("renderer")).toBeVisible();
  expect(
    screen.queryByRole("button", { name: "2 activity steps" }),
  ).not.toBeInTheDocument();
  expect(screen.queryByText("source")).not.toBeInTheDocument();
  await user.click(screen.getByText("renderer"));
  expect(screen.getByText("source")).toBeVisible();
  await user.click(screen.getByText("renderer"));
  expect(screen.getByText("source")).not.toBeVisible();
});

it("keeps an expanded thought open at turn end without rereading earlier activity", async () => {
  const turn: TranscriptTurn = {
    turnId: "thought-turn",
    channelId: null,
    threadRootId: null,
    triggeringEventIds: [],
    newSession: false,
    config: [],
    startedAt: 1,
    partial: false,
    items: [
      {
        id: "thought",
        at: 1,
        type: "thought",
        text: "**Checking the view**\n\nDetails with **formatting**.",
      },
    ],
  };
  const earlierItems: TranscriptTurn["items"] = [
    { id: "previous", at: 1, type: "status", text: "Previous activity" },
  ];
  let earlierReads = 0;
  const earlier: TranscriptTurn = {
    ...turn,
    turnId: "earlier",
    endedAt: 1,
    get items() {
      earlierReads++;
      return earlierItems;
    },
  };
  const user = userEvent.setup();
  const { rerender } = render(
    <ActivityTranscript
      transcript={{ turns: [earlier, turn] }}
      agentName="Agent"
      state={() => "working"}
    />,
  );
  expect(screen.queryByText("formatting")).not.toBeInTheDocument();
  const disclosure = screen
    .getByText("Checking the view", { selector: "summary span" })
    .closest("summary");
  if (!disclosure) throw new Error("Missing thought disclosure");
  await user.click(disclosure);
  expect(screen.getByText("formatting")).toBeVisible();
  expect(
    screen.getByText("Checking the view", { selector: "strong" }),
  ).toBeVisible();
  expect(screen.getByText("Previous activity")).toBeVisible();
  const readsBeforeStop = earlierReads;
  rerender(
    <ActivityTranscript
      transcript={{ turns: [earlier, { ...turn, endedAt: 2 }] }}
      agentName="Agent"
      state={() => "ended"}
    />,
  );
  expect(screen.queryByText("Working")).not.toBeInTheDocument();
  expect(earlierReads).toBe(readsBeforeStop);
  expect(screen.getByText("formatting")).toBeVisible();
  await user.click(disclosure);
  expect(screen.getByText("formatting")).not.toBeVisible();
});

it("resolves author avatars by identity and falls back when that identity is absent", () => {
  const key = "a".repeat(64);
  const listeners = new Set<() => void>();
  let profiles = new Map([
    [key, { name: "Alex", picture: "https://example.com/alex.png" }],
  ]);
  const ensure = vi.fn(async () => {});
  const directory = {
    snapshot: () => profiles,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    ensure,
  };
  const connection = { status: "ready", session: { profiles: directory } };
  const relay = { subscribe: () => () => {}, snapshot: () => connection };
  const agents = {
    subscribe: () => () => {},
    relay: () => relay,
  } as unknown as Agents;
  const turn = {
    turnId: "avatar",
    startedAt: 1,
    config: [],
    items: [
      {
        id: "prompt",
        at: 1,
        type: "prompt",
        author: "Alex",
        authorPubkey: key,
        text: "Hello",
        sections: [],
      },
      {
        id: "unknown",
        at: 1,
        type: "prompt",
        author: "Alex",
        text: "Another person",
        sections: [],
      },
    ],
  } as unknown as TranscriptTurn;
  const { container } = render(
    <AgentsContext.Provider value={agents}>
      <ActivityTranscript
        agentKey="agent"
        agentName="Agent"
        transcript={{ turns: [turn] }}
        state={() => "ended"}
      />
    </AgentsContext.Provider>,
  );
  expect(ensure).toHaveBeenCalledWith([key], "background");
  expect(container.querySelectorAll("img")).toHaveLength(1);
  expect(container.querySelector("img")).toHaveAttribute(
    "src",
    "https://example.com/alex.png",
  );
  act(() => {
    profiles = new Map();
    for (const listener of listeners) listener();
  });
  expect(container.querySelector("img")).toBeNull();
});

it("labels nested tool children with childrenLabel or the default script heading", async () => {
  const user = userEvent.setup();
  const child = (id: string, title: string) => ({
    id,
    toolCallId: id,
    at: 2,
    type: "tool" as const,
    title,
    kind: "read",
    status: "completed",
    input: "",
    output: "",
    diffs: [],
    paths: [],
    truncated: false,
  });
  const turn: TranscriptTurn = {
    turnId: "nested",
    channelId: "channel",
    threadRootId: null,
    triggeringEventIds: [],
    newSession: false,
    config: [],
    startedAt: 1,
    endedAt: 3,
    partial: false,
    items: [
      {
        id: "script",
        toolCallId: "script",
        at: 1,
        type: "tool",
        title: "exec",
        kind: "execute",
        status: "completed",
        input: "",
        output: "",
        diffs: [],
        paths: [],
        truncated: false,
        children: [child("c1", "Read a.ts")],
      },
      {
        id: "subagent",
        toolCallId: "subagent",
        at: 2,
        type: "tool",
        title: "delegate",
        kind: "other",
        status: "completed",
        input: "",
        output: "",
        diffs: [],
        paths: [],
        truncated: false,
        childrenLabel: "Subagent activity",
        children: [child("c2", "Read b.ts")],
      },
    ],
  };
  render(
    <ActivityTranscript
      transcript={{ turns: [turn] }}
      agentName="Agent"
      state={() => "ended"}
    />,
  );
  await user.click(screen.getByText("exec", { exact: true }));
  expect(
    screen.getByText("Calls recorded during this script", { exact: true }),
  ).toBeVisible();
  await user.click(screen.getByText("delegate", { exact: true }));
  expect(screen.getByText("Subagent activity", { exact: true })).toBeVisible();
});

it("titles a Buzz tool's row and leaves another server's tool as sent", async () => {
  const at = Date.parse("2026-10-08T12:00:00Z");
  const call = (id: string, title: string) => ({
    id,
    at,
    type: "tool" as const,
    toolCallId: id,
    title,
    kind: "other",
    status: "completed",
    input: "{}",
    output: "",
    paths: [],
    diffs: [],
    truncated: false,
  });
  render(
    <ActivityTranscript
      transcript={{
        turns: [
          {
            turnId: "turn",
            channelId: "channel",
            threadRootId: null,
            triggeringEventIds: [],
            newSession: true,
            config: [],
            startedAt: at,
            endedAt: at + 1,
            partial: false,
            items: [
              call("buzz", "mcp__buzz__channel_list"),
              call("other", "mcp__other__read"),
            ],
          },
        ],
      }}
      agentName="Sol"
      state={() => "ended"}
    />,
  );
  const user = userEvent.setup();
  const buzz = screen.getByText("List channels");
  expect(buzz).toHaveTextContent(/^List channels$/);
  await user.click(buzz);
  expect(
    screen.getByText("mcp__buzz__channel_list", { selector: "pre" }),
  ).toBeVisible();
  // Not "Read messages": the server is not Buzz, so nothing is made of it.
  expect(screen.getByText("mcp__other__read")).not.toHaveProperty(
    "tagName",
    "PRE",
  );
  expect(screen.queryByText("Read messages")).not.toBeInTheDocument();
});

it("shows an over-budget agent reply as its exact source instead of Markdown", async () => {
  // GFM pads the 60 one-cell rows to the header's 200 columns.
  const body = `|${"h|".repeat(200)}\n|${"-|".repeat(200)}\n${"|x|\n".repeat(60)}`;
  const at = Date.UTC(2026, 9, 20, 20, 1, 28);
  const { container } = render(
    <ActivityTranscript
      transcript={{
        turns: [
          {
            turnId: "t",
            startedAt: at,
            endedAt: at + 9000,
            threadRootId: null,
            config: [],
            items: [
              { id: "reply", at: at + 1000, type: "message", text: body },
            ],
          } as never,
        ],
      }}
      agentName="Sol"
      state={() => "ended"}
    />,
  );
  await userEvent.click(screen.getByText("Sol"));
  const reply = container.querySelector('[class*="plain"]');
  expect(reply?.textContent).toBe(body);
  expect(container.querySelector("table")).toBeNull();
});

const LIVE_AT = Date.UTC(2026, 10, 5, 18, 0, 0);

const mkTool = (id: string, patch: Partial<ToolItem> = {}): ToolItem => ({
  id,
  toolCallId: id,
  at: LIVE_AT,
  completedAt: LIVE_AT + 500,
  type: "tool",
  title: `Run echo ${id}`,
  kind: "execute",
  status: "completed",
  input: "{}",
  output: `out-${id}`,
  paths: [],
  diffs: [],
  truncated: false,
  ...patch,
});

const mkTurn = (
  items: TranscriptTurn["items"],
  patch: Partial<TranscriptTurn> = {},
): TranscriptTurn => ({
  turnId: "t-live",
  channelId: "ch",
  threadRootId: null,
  triggeringEventIds: [],
  startedAt: LIVE_AT,
  newSession: false,
  partial: false,
  config: [],
  items,
  ...patch,
});

const renderTurn = (
  items: TranscriptTurn["items"],
  state: "working" | "ended" = "working",
  patch?: Partial<TranscriptTurn>,
) => (
  <ActivityTranscript
    transcript={{ turns: [mkTurn(items, patch)] }}
    agentName="Atlas"
    state={() => state}
  />
);

const toggleDetails = (el: HTMLDetailsElement, open: boolean) => {
  act(() => {
    el.open = open;
    fireEvent(el, new Event("toggle"));
  });
};

const timerPrompt = (id: string) => ({
  id,
  at: LIVE_AT,
  type: "prompt" as const,
  text: "<context>\nScope: thread\n</context>",
  sections: [
    { tag: "context", body: "Scope: thread" },
    { tag: "buzz-timer", body: "Prompt: Check rollout" },
  ],
  steer: false,
});

const quietTurn = (noteText: string, ended = true): TranscriptTurn =>
  mkTurn(
    [
      timerPrompt("p-q"),
      {
        id: "m-q",
        at: LIVE_AT + 500,
        type: "message",
        messageId: "ev-inside-quiet",
        text: noteText,
        posted: false,
      },
    ],
    { turnId: "t-quiet", ...(ended ? { endedAt: LIVE_AT + 1000 } : {}) },
  );

it("folds routine runs, surfaces inline failure reasons, and keeps raw commands and reply code copy reachable", async () => {
  const user = userEvent.setup();
  const { container } = render(
    renderTurn(
      [
        {
          id: "p1",
          at: LIVE_AT,
          type: "prompt",
          author: "Morgan",
          text: "Fix the failing outbox test",
          sections: [],
          steer: false,
        },
        mkTool("r1", {
          title: "Read /Users/dev/work/app/src/outbox.ts",
          kind: "read",
          paths: ["/Users/dev/work/app/src/outbox.ts"],
        }),
        mkTool("r2", {
          title: "Search retry",
          kind: "search",
          paths: ["/Users/dev/work/app/src/retry.ts"],
        }),
        mkTool("r3", {
          title: "Run zsh -lc 'cd /Users/dev/work/app && git status'",
        }),
        mkTool("f1", {
          title: "Run zsh -lc 'cd /Users/dev/work/app && pnpm test'",
          status: "failed",
          output: "FAIL src/outbox.test.ts\nCommand exited with code 1",
        }),
        mkTool("e1", {
          title: "Edit /Users/dev/work/app/src/outbox.ts",
          kind: "edit",
          paths: ["/Users/dev/work/app/src/outbox.ts"],
          diffs: [
            {
              path: "/Users/dev/work/app/src/outbox.ts",
              oldText: "old()",
              newText: "new1()\nnew2()",
            },
          ],
        }),
        {
          id: "m1",
          at: LIVE_AT + 25_000,
          type: "message",
          text: "Patched `outbox.ts`.\n\n```sh\npnpm test\n```",
          posted: true,
        },
      ],
      "ended",
      {
        turnId: "t-hybrid",
        newSession: true,
        config: ["Claude Sonnet"],
        context: { used: 50_000, size: 200_000 },
        endedAt: LIVE_AT + 30_000,
        outcome: "ended",
      },
    ),
  );

  expect(screen.getByText("1 read · 1 search · 1 command")).toBeVisible();
  expect(screen.queryByText("git status")).not.toBeInTheDocument();
  expect(screen.getByText("exit 1")).toBeVisible();
  expect(screen.getByText("FAIL src/outbox.test.ts")).toBeVisible();
  expect(screen.getByText("Claude Sonnet")).toBeVisible();
  expect(screen.getByText("50k / 200k")).toBeVisible();

  await user.click(screen.getByText("1 read · 1 search · 1 command"));
  expect(screen.getByText("git status")).toBeVisible();
  await user.click(screen.getByText("retry"));
  expect(
    screen.getByText("/Users/dev/work/app/src/retry.ts", { selector: "pre" }),
  ).toBeVisible();

  await user.click(screen.getByText("pnpm test", { selector: "summary span" }));
  expect(
    screen.getByText("Run zsh -lc 'cd /Users/dev/work/app && pnpm test'", {
      selector: "pre",
    }),
  ).toBeVisible();

  const reply = container.querySelector<HTMLDetailsElement>(
    'details[data-entry="item:m1"]',
  );
  if (!reply) throw new Error("Missing reply");
  expect(screen.getByText("outbox.ts", { selector: "code" })).toBeVisible();
  expect(
    within(reply).getByRole("button", { name: /copy/i }),
  ).toBeInTheDocument();
});

it("preserves full thought text, literal prompt XML, and running-to-failed DOM identity", async () => {
  const user = userEvent.setup();
  const longFirstLine = `${"Checking ".repeat(20)}ENDMARKER`;
  const { container, rerender } = render(
    renderTurn([
      {
        id: "p",
        at: LIVE_AT,
        type: "prompt",
        author: "Sam",
        text: "<context>\nkeep me\n</context>\nContent: keep line\nnext line",
        sections: [],
        steer: false,
      },
      {
        id: "th",
        at: LIVE_AT + 100,
        type: "thought",
        text: `${longFirstLine}\n\nsecond paragraph`,
      },
      mkTool("a", { status: "in_progress" }),
    ]),
  );

  const promptEl = container.querySelector<HTMLDetailsElement>(
    '[data-entry="item:p"]',
  );
  expect(promptEl?.open).toBe(true);
  expect(promptEl?.textContent).toContain("<context>");
  expect(promptEl?.textContent).toContain("Content: keep line");

  const thoughtEl = container.querySelector<HTMLDetailsElement>(
    '[data-entry="item:th"]',
  );
  await user.click(thoughtEl?.querySelector("summary") as HTMLElement);
  expect(thoughtEl?.textContent).toContain("ENDMARKER");
  expect(thoughtEl?.textContent).toContain("second paragraph");

  const rowA = container.querySelector<HTMLDetailsElement>(
    '[data-entry="item:a"]',
  );
  const rowASummary = rowA?.querySelector("summary") as HTMLElement;
  await user.click(rowASummary);
  rowASummary.focus();
  expect(screen.getByText("out-a")).toBeVisible();

  rerender(
    renderTurn([mkTool("a", { status: "failed" }), mkTool("b"), mkTool("c")]),
  );
  const rowAAfter = container.querySelector<HTMLDetailsElement>(
    '[data-entry="item:a"]',
  );
  expect(rowAAfter).toBe(rowA);
  expect(rowAAfter?.open).toBe(true);
  expect(rowASummary).toHaveFocus();
});

it("keeps a reader-opened work cluster open across live updates and unmounts its rows when closed", () => {
  const { container, rerender } = render(
    renderTurn(["a", "b", "c"].map((id) => mkTool(id))),
  );
  const cluster = () =>
    container.querySelector<HTMLDetailsElement>(
      'details[data-type="cluster"]',
    ) as HTMLDetailsElement;
  toggleDetails(cluster(), true);
  const firstRow = container.querySelector<HTMLDetailsElement>(
    'details[data-entry="item:a"]',
  ) as HTMLDetailsElement;
  toggleDetails(firstRow, true);
  rerender(renderTurn(["a", "b", "c", "x"].map((id) => mkTool(id))));
  expect(cluster().open).toBe(true);
  toggleDetails(firstRow, false);
  rerender(renderTurn(["a", "b", "c", "x", "y"].map((id) => mkTool(id))));
  expect(cluster().open).toBe(true);
  toggleDetails(cluster(), false);
  rerender(renderTurn(["a", "b", "c", "x", "y", "z"].map((id) => mkTool(id))));
  expect(cluster().open).toBe(false);
  expect(container.querySelector('details[data-entry="item:a"]')).toBeNull();
});

it("preserves an opened row and focus across live folding, and reopens when shrinking below threshold", () => {
  const { container, rerender } = render(
    renderTurn([mkTool("f1"), mkTool("f2")]),
  );
  const rowF1 = container.querySelector<HTMLDetailsElement>(
    'details[data-entry="item:f1"]',
  );
  if (!rowF1) throw new Error("Missing row f1");
  toggleDetails(rowF1, true);
  const summaryF1 = rowF1.querySelector<HTMLElement>(":scope > summary");
  summaryF1?.focus();

  rerender(renderTurn([mkTool("f1"), mkTool("f2"), mkTool("f3")]));
  expect(container.querySelector('details[data-entry="item:f1"]')).toBe(rowF1);
  expect(summaryF1).toHaveFocus();

  const cluster = container.querySelector<HTMLDetailsElement>(
    'details[data-type="cluster"]',
  );
  if (!cluster) throw new Error("Missing fold cluster");
  toggleDetails(cluster, false);
  expect(container.querySelector('details[data-entry="item:f1"]')).toBeNull();

  rerender(
    renderTurn([
      mkTool("f1"),
      mkTool("f2"),
      mkTool("f3", { status: "failed" }),
    ]),
  );
  expect(cluster.open).toBe(true);
  expect(
    container.querySelector('details[data-entry="item:f1"]'),
  ).not.toBeNull();
});

it("keeps both halves open when a middle failure splits an open work cluster", () => {
  const ids = ["s1", "s2", "s3", "s4", "s5", "s6", "s7"];
  const { container, rerender } = render(
    renderTurn(ids.map((id) => mkTool(id))),
  );
  toggleDetails(
    container.querySelector<HTMLDetailsElement>(
      'details[data-type="cluster"]',
    ) as HTMLDetailsElement,
    true,
  );
  rerender(
    renderTurn(
      ids.map((id) =>
        mkTool(id, { status: id === "s4" ? "failed" : "completed" }),
      ),
    ),
  );
  const clusters = [
    ...container.querySelectorAll<HTMLDetailsElement>(
      'details[data-type="cluster"]',
    ),
  ].filter(
    (d) => !d.querySelector(":scope > summary")?.hasAttribute("aria-hidden"),
  );
  expect(clusters.map((c) => c.open)).toEqual([true, true]);
});

it("keeps opened live and trailing singleton tools mounted when running calls complete", () => {
  const runView = render(
    renderTurn([
      mkTool("r1"),
      mkTool("r2"),
      mkTool("r3"),
      mkTool("r4", { status: "in_progress" }),
    ]),
  );
  const runRow = runView.container.querySelector<HTMLDetailsElement>(
    'details[data-entry="item:r4"]',
  );
  if (!runRow) throw new Error("Missing r4");
  toggleDetails(runRow, true);
  runView.rerender(
    renderTurn([mkTool("r1"), mkTool("r2"), mkTool("r3"), mkTool("r4")]),
  );
  const runAfter = runView.container.querySelector<HTMLDetailsElement>(
    'details[data-entry="item:r4"]',
  );
  expect(runAfter).toBe(runRow);
  expect(runAfter?.open).toBe(true);
  expect(runAfter?.textContent).toContain("out-r4");

  const parView = render(
    renderTurn([mkTool("p1", { status: "in_progress" }), mkTool("p2")]),
  );
  const rowP2 = parView.container.querySelector<HTMLDetailsElement>(
    'details[data-entry="item:p2"]',
  );
  if (!rowP2) throw new Error("Missing p2");
  toggleDetails(rowP2, true);
  parView.rerender(renderTurn([mkTool("p1"), mkTool("p2")]));
  expect(parView.container.querySelector('details[data-entry="item:p2"]')).toBe(
    rowP2,
  );
});

it("keeps an expanded quiet automated turn mounted and focused across new turn objects", async () => {
  const user = userEvent.setup();
  const { container, rerender } = render(
    <ActivityTranscript
      transcript={{ turns: [quietTurn("No change yet")] }}
      agentName="Atlas"
      state={() => "ended"}
    />,
  );
  const turnEl = container.querySelector<HTMLDetailsElement>(
    'article[data-entry="turn:t-quiet"] > details[data-type="turn"]',
  );
  if (!turnEl) throw new Error("Missing quiet turn");
  expect(turnEl.open).toBe(false);
  await user.click(turnEl.querySelector("summary") as HTMLElement);
  const promptEl = container.querySelector<HTMLDetailsElement>(
    'details[data-entry="item:p-q"]',
  );
  const promptSummary =
    promptEl?.querySelector<HTMLElement>(":scope > summary");
  await user.click(promptSummary as HTMLElement);
  promptSummary?.focus();

  rerender(
    <ActivityTranscript
      transcript={{ turns: [quietTurn("Still no change")] }}
      agentName="Atlas"
      state={() => "ended"}
    />,
  );
  expect(
    container.querySelector(
      'article[data-entry="turn:t-quiet"] > details[data-type="turn"]',
    ),
  ).toBe(turnEl);
  expect(container.querySelector('details[data-entry="item:p-q"]')).toBe(
    promptEl,
  );
  expect(promptSummary).toHaveFocus();
});

it("keeps a live automated turn open when it completes as quiet while a row is open, even after focus leaves", async () => {
  const user = userEvent.setup();
  const { container, rerender } = render(
    <ActivityTranscript
      transcript={{ turns: [quietTurn("Checking rollout", false)] }}
      agentName="Atlas"
      state={() => "working"}
    />,
  );
  const turnEl = container.querySelector<HTMLDetailsElement>(
    'article[data-entry="turn:t-quiet"] > details[data-type="turn"]',
  );
  const noteEl = container.querySelector<HTMLDetailsElement>(
    'details[data-entry="item:m-q"]',
  );
  if (!turnEl || !noteEl) throw new Error("Missing live turn or note");
  const noteSummary = noteEl.querySelector<HTMLElement>(":scope > summary");
  await user.click(noteSummary as HTMLElement);
  noteSummary?.blur();
  expect(turnEl.contains(document.activeElement)).toBe(false);

  rerender(
    <ActivityTranscript
      transcript={{ turns: [quietTurn("Checking rollout", true)] }}
      agentName="Atlas"
      state={() => "ended"}
    />,
  );
  expect(
    container.querySelector(
      'article[data-entry="turn:t-quiet"] > details[data-type="turn"]',
    ),
  ).toBe(turnEl);
  expect(turnEl.open).toBe(true);
  expect(container.querySelector('details[data-entry="item:m-q"]')).toBe(
    noteEl,
  );
  expect(noteEl.open).toBe(true);
});

it("opens a quiet automated turn when focus targets an entry inside it", () => {
  const done = vi.fn();
  Element.prototype.scrollIntoView = () => {};
  try {
    const { container } = render(
      <TranscriptFocus.Provider
        value={{ events: ["ev-inside-quiet"], inputs: readerInputs(), done }}
      >
        <ActivityTranscript
          transcript={{ turns: [quietTurn("Focused quiet reply")] }}
          agentName="Atlas"
          state={() => "ended"}
        />
      </TranscriptFocus.Provider>,
    );
    expect(done).toHaveBeenCalledOnce();
    expect(
      container.querySelector(
        'article[data-entry="turn:t-quiet"] > details[data-type="turn"]',
      ),
    ).toHaveProperty("open", true);
  } finally {
    Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  }
});

it("keeps automated turns expanded when they post, edit, fail, have a running tool, show a status notice, or are interrupted", () => {
  const ended = { endedAt: LIVE_AT + 1000 };
  const turns: TranscriptTurn[] = [
    mkTurn(
      [
        timerPrompt("p-p"),
        {
          id: "m-p",
          at: LIVE_AT + 200,
          type: "message",
          text: "Alert",
          posted: true,
        },
      ],
      { turnId: "t-posted", ...ended },
    ),
    mkTurn(
      [
        timerPrompt("p-e"),
        mkTool("e1", {
          title: "Edit src/a.ts",
          kind: "edit",
          paths: ["src/a.ts"],
          diffs: [{ path: "src/a.ts", oldText: "a", newText: "b" }],
        }),
      ],
      { turnId: "t-edit", ...ended },
    ),
    mkTurn([timerPrompt("p-f"), mkTool("f1", { status: "failed" })], {
      turnId: "t-fail",
      ...ended,
    }),
    mkTurn([timerPrompt("p-r"), mkTool("r1", { status: "in_progress" })], {
      turnId: "t-running",
      ...ended,
    }),
    mkTurn(
      [
        timerPrompt("p-s"),
        { id: "s1", at: LIVE_AT + 200, type: "status", text: "Not posted" },
      ],
      { turnId: "t-status", ...ended },
    ),
    mkTurn([timerPrompt("p-i")], {
      turnId: "t-int",
      stopReason: "interrupted",
      ...ended,
    }),
  ];
  const { container } = render(
    <ActivityTranscript
      transcript={{ turns }}
      agentName="Atlas"
      state={() => "ended"}
    />,
  );
  for (const t of turns) {
    const details = container.querySelector<HTMLDetailsElement>(
      `article[data-entry="turn:${t.turnId}"] > details[data-type="turn"]`,
    );
    expect(details?.open).toBe(true);
    expect(details?.querySelector(":scope > summary")).toHaveAttribute(
      "aria-hidden",
      "true",
    );
  }
});

it("shows which turn a restart interrupted, which one carries it on, and what never finished", () => {
  const eventId = "a".repeat(64);
  const request = (id: string, resumed = false) => {
    const framed = `<buzz-event>\n${JSON.stringify({ id: eventId, kind: 9, content: "Fix it" })}\n</buzz-event>`;
    return {
      id,
      at: LIVE_AT,
      type: "prompt" as const,
      text: "Fix it",
      sections: promptSections(
        resumed ? `${framed}\n\n${RESUMED_PROMPT}` : framed,
      ),
      steer: false,
    };
  };
  const cut = mkTool("cut", { status: "in_progress" });
  const stopped = mkTurn([request("p1"), cut], {
    turnId: "t-stopped",
    endedAt: LIVE_AT + 1000,
  });
  const show = (turns: TranscriptTurn[], working = false) => (
    <ActivityTranscript
      transcript={{ turns }}
      agentName="Atlas"
      state={() => (working ? "working" : undefined)}
    />
  );
  const turn = (id: string) => {
    const article = document.querySelector<HTMLElement>(
      `article[data-entry="turn:${id}"]`,
    );
    if (!article) throw new Error(`No turn ${id}`);
    return within(article);
  };

  // Nothing says why it ended, only that the command has no result.
  const { rerender } = render(show([stopped]));
  expect(turn("t-stopped").getByText("Completed")).toBeInTheDocument();
  expect(turn("t-stopped").getByText("No result")).toBeVisible();

  // Asked again without the resume note: a retry, not a resumed turn.
  const again = mkTurn(
    [request("p2"), mkTool("live", { status: "in_progress" })],
    { turnId: "t-again" },
  );
  rerender(show([stopped, again], true));
  expect(screen.queryByText("Interrupted")).toBeNull();
  expect(screen.queryByText("Resumed")).toBeNull();

  const resumed = {
    ...again,
    items: [request("p2", true), ...again.items.slice(1)],
  };
  rerender(show([stopped, resumed], true));
  // The turn and its command.
  expect(turn("t-stopped").getAllByText("Interrupted")).toHaveLength(2);
  expect(turn("t-stopped").queryByText("Completed")).toBeNull();
  expect(turn("t-again").getByText("Resumed")).toBeVisible();
  expect(turn("t-again").getByText("Running")).toBeVisible();

  // ACP replays date the latest turn's end while it still works.
  rerender(show([stopped, { ...resumed, endedAt: LIVE_AT + 9000 }], true));
  expect(turn("t-again").getByText("Running")).toBeVisible();

  // A quiet automated turn the message had joined does not fold away.
  const joined = { ...request("p3"), steer: true };
  const timer = mkTurn([timerPrompt("p-t"), joined], {
    turnId: "t-timer",
    endedAt: LIVE_AT + 1000,
  });
  rerender(show([timer, resumed], true));
  expect(turn("t-timer").getByText("Interrupted")).toBeVisible();
});

it("keeps an opened trailing note mounted and visible when a new tool starts", async () => {
  const user = userEvent.setup();
  const note = {
    id: "n1",
    at: LIVE_AT + 1500,
    type: "message" as const,
    text: "Checking the next step in detail",
  };
  const { container, rerender } = render(
    renderTurn([mkTool("c1"), mkTool("c2"), mkTool("c3"), note]),
  );
  const noteEl = container.querySelector<HTMLDetailsElement>(
    'details[data-entry="item:n1"]',
  );
  if (!noteEl) throw new Error("Missing note");
  await user.click(noteEl.querySelector("summary") as HTMLElement);
  rerender(
    renderTurn([
      mkTool("c1"),
      mkTool("c2"),
      mkTool("c3"),
      note,
      mkTool("c4", { status: "in_progress" }),
    ]),
  );
  expect(container.querySelector('details[data-entry="item:n1"]')).toBe(noteEl);
  expect(noteEl.open).toBe(true);
  expect(screen.getByText("Checking the next step in detail")).toBeVisible();
});

it("caps large write diffs at 200 lines and reveals the rest on Show all", async () => {
  const user = userEvent.setup();
  const bigBody = Array.from({ length: 250 }, (_, i) => `line-${i + 1}`).join(
    "\n",
  );
  render(
    renderTurn(
      [
        mkTool("w-big", {
          title: "Write src/big.ts",
          kind: "edit",
          input: JSON.stringify({ file_path: "src/big.ts", content: bigBody }),
          output: "",
          paths: ["src/big.ts"],
          diffs: [{ path: "src/big.ts", newText: bigBody }],
        }),
      ],
      "ended",
      { endedAt: LIVE_AT + 1000 },
    ),
  );
  await user.click(screen.getByText("big.ts", { selector: "summary span" }));
  expect(screen.getByText("+ line-200")).toBeVisible();
  expect(screen.queryByText("+ line-250")).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: /Show all 250 lines/ }));
  expect(screen.getByText("+ line-250")).toBeVisible();
});

it("keeps full raw output accessible on failed and succeeded structured edits", async () => {
  const user = userEvent.setup();
  const fullDiagnostic = `Edit failed: old_string not found\n${"x".repeat(160)}\nEND_OF_DIAGNOSTIC`;
  const { container } = render(
    renderTurn(
      [
        mkTool("e-fail", {
          title: "Edit src/auth.ts",
          kind: "edit",
          status: "failed",
          output: fullDiagnostic,
          paths: ["src/auth.ts"],
          diffs: [{ path: "src/auth.ts", oldText: "old()", newText: "new()" }],
        }),
        mkTool("e-ok", {
          title: "Edit src/ok.ts",
          kind: "edit",
          output: "Applied edit cleanly to src/ok.ts",
          paths: ["src/ok.ts"],
          diffs: [{ path: "src/ok.ts", oldText: "a()", newText: "b()" }],
        }),
      ],
      "ended",
      { endedAt: LIVE_AT + 1000 },
    ),
  );

  const failEl = container.querySelector<HTMLDetailsElement>(
    'details[data-entry="item:e-fail"]',
  );
  await user.click(failEl?.querySelector("summary") as HTMLElement);
  expect(screen.getByText(/END_OF_DIAGNOSTIC/)).toBeVisible();
  expect(
    screen.getByRole("button", { name: "Copy output" }),
  ).toBeInTheDocument();

  const okEl = container.querySelector<HTMLDetailsElement>(
    'details[data-entry="item:e-ok"]',
  );
  await user.click(okEl?.querySelector("summary") as HTMLElement);
  expect(
    screen.queryByText("Applied edit cleanly to src/ok.ts"),
  ).not.toBeInTheDocument();
  await user.click(within(okEl as HTMLElement).getByText("Raw data"));
  expect(screen.getByText("Applied edit cleanly to src/ok.ts")).toBeVisible();
});

it("opens a reply once its post is confirmed, keeps it folded when the reader folds it, and opens it again for a link to it", async () => {
  const user = userEvent.setup();
  Element.prototype.scrollIntoView = () => {};
  const view = (posted: boolean | undefined, events: string[] = []) => (
    <TranscriptFocus.Provider
      value={{ events, inputs: readerInputs(), done: () => {} }}
    >
      {renderTurn([
        timerPrompt("p-post"),
        {
          id: "m-post",
          at: LIVE_AT + 500,
          type: "message",
          messageId: "ev-post",
          text: "Shipped it.\n\nSecond paragraph.",
          ...(posted === undefined ? {} : { posted }),
        },
      ])}
    </TranscriptFocus.Provider>
  );
  const row = (id: string) => {
    const found = document.querySelector<HTMLDetailsElement>(
      `details[data-entry="item:${id}"]`,
    );
    if (!found) throw new Error(`Missing ${id}`);
    return found;
  };
  try {
    const { rerender } = render(view(undefined));
    expect(row("m-post").open).toBe(false);

    rerender(view(true));
    expect(row("m-post").open).toBe(true);
    expect(screen.getByText("Second paragraph.")).toBeVisible();
    expect(row("p-post").open).toBe(false);

    const summary = row("m-post").querySelector("summary") as HTMLElement;
    await user.click(summary);
    await waitFor(() => expect(summary).toHaveTextContent("Shipped it."));
    rerender(view(true));
    expect(row("m-post").open).toBe(false);

    rerender(view(true, ["ev-post"]));
    expect(row("m-post").open).toBe(true);
  } finally {
    Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  }
});

it("renders a posted message inside a yielded script with agent attribution and Yielded status", () => {
  const { container } = render(
    renderTurn(
      [
        mkTool("script-1", {
          title: "exec",
          status: "yielded",
          output: "",
          children: [
            {
              id: "nested-post",
              at: LIVE_AT + 100,
              type: "message",
              text: "Posted from inside a script",
              posted: true,
            },
          ],
        }),
      ],
      "ended",
      { endedAt: LIVE_AT + 1000 },
    ),
  );
  const scriptEl = container.querySelector<HTMLDetailsElement>(
    'details[data-entry="item:script-1"]',
  );
  if (!scriptEl) throw new Error("Missing script");
  expect(within(scriptEl).getByText("Yielded")).toBeInTheDocument();
  const nestedMsg = scriptEl.querySelector<HTMLDetailsElement>(
    'details[data-entry="item:nested-post"]',
  );
  if (!nestedMsg) throw new Error("Missing nested posted message");
  expect(within(nestedMsg).getByText("Atlas")).toBeInTheDocument();
  expect(within(nestedMsg).getByText("Posted")).toBeInTheDocument();
});

it("pauses the live Working elapsed timer while the panel is covered", () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(LIVE_AT + 2_000);
    const tree = (shown: boolean) => (
      <PaneShownScope shown={shown}>{renderTurn([], "working")}</PaneShownScope>
    );
    const view = render(tree(true));
    expect(screen.getByText("2.0s")).toBeInTheDocument();

    act(() => vi.advanceTimersByTime(3_000));
    expect(screen.getByText("5.0s")).toBeInTheDocument();

    view.rerender(tree(false));
    act(() => vi.advanceTimersByTime(10_000));
    expect(screen.getByText("5.0s")).toBeInTheDocument();

    view.rerender(tree(true));
    expect(screen.getByText("15s")).toBeInTheDocument();
  } finally {
    vi.useRealTimers();
  }
});
