// Every screen that shares the Markdown renderer, each in its own host with
// that host's CSS and the app's fonts, for rendered checks across themes,
// widths and the app's text scale.
import "@fontsource-variable/inter/wght.css";
import "@fontsource-variable/inter/wght-italic.css";
import "@fontsource/jetbrains-mono/400.css";
import { createRoot } from "react-dom/client";
import { MessageMarkdown } from "../../src/features/messages/MessageMarkdown";
import { PluginMessageBody } from "../../src/features/messages/PluginMessageBody";
import { PluginReadme } from "../../src/app/PluginReadme";
import { CanvasEditor } from "../../src/bundled/channels/CanvasEditor";
import { CanvasMarkdown } from "../../src/bundled/channels/CanvasView";
import type { ChannelCanvas } from "../../src/features/channel-templates/capability";
import { GitHubBody } from "../../src/bundled/github/GitHubBody";
import { Body as RepoBody } from "../../src/bundled/repos/RepoPage";
import { InstructionsMarkdown } from "../../src/bundled/watching/InstructionsMarkdown";
import "../../src/bundled/watching/AttentionPage.css";
import { ActivityTranscript } from "../../src/features/agents/ActivityTranscript";
import { TranscriptPanel } from "../../src/features/agents/TranscriptPanel";
import { activityTranscript } from "../../src/features/agents/activity-transcript";
import { createAgentMemories } from "../../src/features/agents/memory";
import { MemoryPanel } from "../../src/features/agents/MemoryPanel";
import type { Agent } from "../../src/features/agents/service";
import { ToastProvider } from "../../src/shared/design-system/ui/Toast";
import "../../src/shared/styles/globals.css";

const LONG_INLINE = `release_${"unbroken_token_".repeat(18)}`;

const SAMPLE = [
  "# Title",
  "## Section",
  "### Topic",
  "#### Detail",
  "Text with `code`, ~~gone~~ and [a link](https://example.com).",
  `A wrapping snippet: \`${LONG_INLINE}\`.`,
  "- one\n  - two\n    - three",
  "1. first\n2. second",
  "- [x] done",
  "> quoted",
  "---",
  "| a | b |\n| - | - |\n| 1 | 2 |",
  "```\nconst value = 1;\n```",
].join("\n\n");

// Indented, unbroken lines and a document too deep to render.
const LONG_CODE = `\`\`\`\n${Array.from({ length: 60 }, (_, line) => `  ${line} ${"x".repeat(160)}`).join("\n")}\n\`\`\``;
// Fits at a wide width, but wraps past the height cap in a narrow pane.
const RESPONSIVE_CODE = `\`\`\`\n${`responsive_${"x".repeat(60)}\n`.repeat(12)}\`\`\``;
const TOO_DEEP = `${">".repeat(120)} ${"deep ".repeat(200)}`;

// Six lines of each block that line clamping skips, and three paragraphs, for
// the clamped body.
const TALL_BODIES = {
  table: `| n |\n| - |\n${Array.from({ length: 6 }, (_, n) => `| ${n} |`).join("\n")}`,
  code: `\`\`\`\n${Array.from({ length: 6 }, (_, n) => `line ${n}`).join("\n")}\n\`\`\``,
  card: "card:six",
  paragraphs: "First paragraph\n\nSecond paragraph\n\nThird paragraph",
};
// Readers return the same snapshot until it changes, as the host's do.
const reader = <T,>(entries: readonly T[]) => ({
  snapshot: () => entries,
  subscribe: () => () => {},
});
const none = reader([]);
const card = {
  key: "fixture:card",
  pluginId: "fixture",
  revision: "1",
  id: "card",
  title: "Card",
  matches: (message: { content: string }) => message.content === "card:six",
  component: () => (
    <div style={{ display: "grid", gap: 4 }}>
      {["one", "two", "three", "four", "five", "six"].map((row) => (
        <span key={row}>Row {row}</span>
      ))}
    </div>
  ),
};
const bodyExtensions = {
  tools: none,
  inline: none,
  messages: reader([card]),
};

/** A saved Canvas holding content, with no relay behind it. */
function canvasOf(content: string) {
  const event = {
    id: "c".repeat(64),
    pubkey: "d".repeat(64),
    created_at: 1,
    kind: 40100,
    tags: [],
    content,
    sig: "e".repeat(128),
  };
  return {
    available: true,
    read: async () => event,
    save: async () => event,
    history: async () => ({ revisions: [event], next: undefined }),
  } as unknown as ChannelCanvas;
}
const profiles = {
  snapshot: () => new Map(),
  subscribe: () => () => {},
  ensure: async () => {},
};

const params = new URLSearchParams(location.search);
const html = document.documentElement;
html.dataset.colorMode = params.get("mode") ?? "light";
// The app's text scale, as the appearance service sets it.
html.style.setProperty("--buzz-text-scale", params.get("scale") ?? "1");

const agent = "a".repeat(64);
const at = Date.parse("2026-11-04T12:00:00Z");
const frame = (seq: number, kind: string, payload: unknown = {}) => ({
  seq,
  timestamp: new Date(at + seq * 1000).toISOString(),
  kind,
  agentIndex: 0,
  channelId: null,
  sessionId: "S",
  turnId: "t1",
  payload,
});
const reply = (seq: number, text: string, messageId: string) =>
  frame(seq, "acp_read", {
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: "S",
      update: {
        sessionUpdate: "agent_message_chunk",
        messageId,
        content: { type: "text", text },
      },
    },
  });
const working = params.has("working");
const transcript = activityTranscript(
  [
    {
      id: "1".padStart(64, "0"),
      agent,
      receivedAt: at,
      plaintext: JSON.stringify({
        kind: "batch",
        payload: {
          events: [
            frame(0, "turn_started"),
            reply(1, SAMPLE, "m1"),
            frame(2, "acp_read", {
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "S",
                update: { sessionUpdate: "tool_call", toolCallId: "c1" },
              },
            }),
            reply(3, LONG_CODE, "m2"),
            ...(working
              ? []
              : [frame(4, "turn_completed", { outcome: "completed" })]),
          ],
        },
      }),
    },
  ],
  { agent },
);

const memories = createAgentMemories(
  async () => ({
    entries: [
      { slug: "core", body: SAMPLE, eventId: "b".repeat(64), createdAt: 1 },
    ],
    partial: false,
  }),
  "c".repeat(64),
  () => true,
);
const memoryAgent = {
  key: agent,
  pubkey: agent,
  name: "Ada",
  relay: "wss://current.example",
  place: "here",
} as Agent;

const scope = { viewer: agent, communityOrigin: "https://current.example" };

const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(
  <ToastProvider>
    <main
      style={{
        width: Number(params.get("width") ?? 1100),
        maxWidth: "100%",
        padding: 16,
        background: "var(--surface-panel)",
        color: "var(--text-standard)",
      }}
    >
      <section data-screen="message" className="text-message">
        <MessageMarkdown
          row={{
            id: "fixture-message",
            channelId: "fixture-channel",
            authorId: "fixture-author",
            content: `${SAMPLE}\n\n${LONG_CODE}\n\n${RESPONSIVE_CODE}`,
            createdAt: 1,
            mentions: [],
            participants: [],
            attachments: [],
            reactions: [],
            replyCount: 0,
            emoji: [],
          }}
          media={() => undefined}
          onOpenLink={() => false}
        />
      </section>
      <section data-screen="message-body">
        {[1, 2].flatMap((lines) =>
          Object.entries(TALL_BODIES).map(([kind, content]) => (
            <div key={`${kind}-${lines}`} data-body={kind} data-lines={lines}>
              <PluginMessageBody
                row={{
                  id: `fixture-${kind}`,
                  channelId: "fixture-channel",
                  authorId: "fixture-author",
                  content,
                  createdAt: 1,
                  mentions: [],
                  participants: [],
                  attachments: [],
                  reactions: [],
                  replyCount: 0,
                  emoji: [],
                }}
                media={() => undefined}
                onOpenLink={() => false}
                lines={lines}
                extensions={bodyExtensions}
              />
            </div>
          )),
        )}
      </section>
      {/* The real Canvas editor, reading a local Canvas. */}
      <section data-screen="canvas">
        <CanvasEditor
          canvas={canvasOf(SAMPLE)}
          profiles={profiles}
          scope="fixture"
          channelId="11111111-1111-4111-8111-111111111111"
        />
      </section>
      <section data-screen="canvas-host">
        <CanvasEditor
          canvas={canvasOf(LONG_CODE)}
          profiles={profiles}
          scope="fixture"
          channelId="22222222-2222-4222-8222-222222222222"
        />
      </section>
      <section data-screen="canvas-source">
        <CanvasMarkdown content={TOO_DEEP} openLink={() => false} />
      </section>
      <section data-screen="repo" className="repos-page text-body">
        <RepoBody text={SAMPLE} open={async () => {}} scope={scope} />
      </section>
      <section data-screen="memory">
        <MemoryPanel
          agent={memoryAgent}
          memories={memories.capability}
          agents={{ subscribe: () => () => {}, memberships: () => [] }}
        />
      </section>
      <section data-screen="transcript">
        {working ? (
          <TranscriptPanel
            agent={memoryAgent}
            read={async () => transcript}
            readKey="S"
            working
            refreshWhileWorking={false}
            reading="Reading transcript…"
            failed="Could not read transcript"
            missing={null}
          />
        ) : (
          <ActivityTranscript
            transcript={transcript}
            agentName="Ada"
            state={() => "ended"}
            follow={false}
          />
        )}
      </section>
      <section data-screen="plugin-readme">
        <PluginReadme text={SAMPLE} />
      </section>
      <section data-screen="github">
        <GitHubBody body={SAMPLE} url="https://github.com/o/r/pull/1" />
      </section>
      <section data-screen="attention" className="attention-page">
        <details className="attention-instructions" open>
          <summary>Instructions</summary>
          <InstructionsMarkdown text={SAMPLE} />
        </details>
      </section>
    </main>
  </ToastProvider>,
);
