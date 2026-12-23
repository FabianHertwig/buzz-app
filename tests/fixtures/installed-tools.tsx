import { Context } from "@deepseek-ai/cordis";
import { useEffect, useId, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { ConversationService } from "../../src/features/conversation/service";
import type { ComposerToolProps } from "../../src/features/conversation/contracts";
import type { RelaySession } from "../../src/features/relay/session";
import type { PluginModule } from "../../src/plugins/api";
import { PluginRuntime } from "../../src/plugins/runtime";
import { EyeIcon } from "../../src/shared/design-system/icons";
import { ToastProvider } from "../../src/shared/design-system/ui/Toast";
import { MentionModelsContext } from "../../src/features/agents/react";
import { followupDraft } from "../../src/features/messages/mention-draft";
import { writeView } from "../../src/shared/view-state";
import { createAgentChoices } from "../../src/features/agents/choices";
import { pluginUi } from "../../src/features/plugin-ui/service";
import { createAgentLibrary } from "../../src/features/agents/library";
import "@fontsource-variable/inter/wght.css";
import "../../src/shared/styles/globals.css";

// The real composer with tools an installed plugin draws: they know nothing of
// the menu a narrow toolbar folds them into. No relay, identity or writes.
const size = { width: 32, height: 32, padding: 0 };
function Poll() {
  const id = useId();
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        aria-label="Poll"
        style={size}
        aria-expanded={open}
        popoverTarget={id}
      >
        P
      </button>
      <div
        id={id}
        popover="auto"
        role="dialog"
        aria-label="New poll"
        onToggle={(event) => setOpen(event.newState === "open")}
      >
        <button type="button" aria-pressed="true">
          One day
        </button>
      </div>
    </>
  );
}
function Snippet({ focus }: ComposerToolProps) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      // Only the composer on screen answers, as an installed plugin may check.
      if (event.key === "F9" && button.current?.checkVisibility())
        setOpen(true);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  return (
    <>
      <button
        type="button"
        ref={button}
        aria-label="Snippet"
        style={size}
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        S
      </button>
      {open && (
        <SnippetDialog
          close={() => {
            setOpen(false);
            focus();
          }}
        />
      )}
    </>
  );
}
function SnippetDialog({ close }: { close(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const text = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
    text.current?.focus();
  }, []);
  return (
    <dialog ref={dialog} aria-label="New snippet" onClose={close}>
      <textarea ref={text} aria-label="Snippet text" />
    </dialog>
  );
}
function Record() {
  const [on, setOn] = useState(false);
  return (
    <button
      type="button"
      aria-label="Record"
      style={size}
      aria-pressed={on}
      onClick={() => setOn(!on)}
    >
      R
    </button>
  );
}
const Stamp = ({ insertText }: ComposerToolProps) => (
  <button
    type="button"
    aria-label="Stamp"
    style={size}
    onClick={() => insertText("Stamped")}
  >
    S
  </button>
);
/** What it could do is hidden, not disabled. */
const Locked = () => (
  <>
    <button type="button" aria-label="Locked" style={size} disabled>
      L
    </button>
    <button
      type="button"
      aria-label="Unlock"
      style={{ ...size, visibility: "hidden" }}
    >
      U
    </button>
  </>
);
const { Dialog, IconButton, Menu, Popover, SplitButton } = pluginUi;
const Quiet = () => (
  <button type="button" aria-label="Quiet" style={{ ...size, display: "none" }}>
    Q
  </button>
);
/** Drawn with the host's own parts, whose popups fade out elsewhere. */
const withParts = {
  Color: () =>
    Menu && (
      <Menu aria-label="Color" items={[{ label: "Red", onSelect: () => {} }]} />
    ),
  Note: () =>
    Popover && (
      <Popover label="Note" title="New note">
        <button type="button">Save note</button>
      </Popover>
    ),
  Preview: () => {
    const [open, setOpen] = useState(false);
    return (
      IconButton && (
        <>
          <IconButton
            icon={<EyeIcon />}
            aria-label="Preview"
            aria-expanded={params.has("expanded") ? open : undefined}
            onClick={() => {
              // A tool may load before it opens its dialog.
              if (params.has("late"))
                requestAnimationFrame(() => setOpen(true));
              else setOpen(true);
            }}
          />
          <Dialog open={open} onOpenChange={setOpen} title="Preview draft">
            <pluginUi.Input aria-label="Name" />
          </Dialog>
        </>
      )
    );
  },
  Share: ({ insertText }: ComposerToolProps) => {
    const [busy, setBusy] = useState(false);
    return (
      SplitButton && (
        <SplitButton
          size="sm"
          disabled={busy}
          menuLabel="Share options"
          items={[{ label: "Pause sharing", onSelect: () => setBusy(true) }]}
          onClick={() => insertText("Shared")}
        >
          Share draft
        </SplitButton>
      )
    );
  },
};
const params = new URLSearchParams(window.location.search);
const parts = params.has("parts");
const installed: PluginModule = {
  inject: ["conversation"],
  apply(ctx) {
    for (const [title, component] of Object.entries(
      parts ? withParts : { Poll, Snippet, Record, Stamp, Locked, Quiet },
    ))
      ctx.conversation.registerTool({
        id: title.toLowerCase(),
        title: `${title} tool`,
        component,
      });
  },
};
const root = new Context();
const runtime = new PluginRuntime(root, async () => installed);
const conversation = new ConversationService(root);
runtime.reconcile([
  {
    manifest: { id: "example.tools", name: "Example tools", apiVersion: 1 },
    enabled: true,
    source: "external",
    revision: "1",
    previous: null,
    reloadable: false,
    error: null,
  },
]);
const library = createAgentLibrary(async () => ({
  definitions: [],
  identities: [],
}));
await library.queries.refresh();
const lifetime = new AbortController();
const scope = "installed-tools-v1";
const empty: readonly never[] = [];
const none = new Map();
const emoji = { status: "ready", entries: [] };
const directory = {
  status: "ready",
  channels: [{ id: "design", name: "design" }],
};
const still = () => () => {};
const session = {
  presence: { status: () => "unknown", limited: () => false, subscribe: still },
  outbox: { supports: () => true },
  emoji: { snapshot: () => emoji, subscribe: still, ensure: async () => {} },
  messages: { send: () => "sent" },
  typing: { snapshot: () => empty, subscribe: still },
  channels: { list: () => directory, subscribeList: still },
  profiles: { snapshot: () => none, subscribe: still, ensure: async () => {} },
  agentLibrary: library.queries,
  agentChoices: createAgentChoices({
    scope,
    library: library.queries,
    signal: lifetime.signal,
  }),
  media: () => undefined,
} as unknown as RelaySession;
// A tagged agent with a choice of effort levels puts the model picker
// on the same folding toolbar, without a live agent.
const agent = { pubkey: "a".repeat(64), name: "Honey" };
const catalog = async () => [
  {
    ...agent,
    current: "local",
    models: [
      {
        id: "local",
        label: "Local",
        effort: "low",
        efforts: [
          { id: "low", label: "Low" },
          { id: "high", label: "High" },
        ],
      },
    ],
  },
];
if (params.has("model")) {
  const draft = followupDraft([agent]);
  writeView(scope, "draft:design", { ...draft, text: `${draft.text}hello` });
}
const mount = document.getElementById("root");
if (!mount) throw new Error("Missing root");
createRoot(mount).render(
  <ToastProvider>
    {/* Somewhere to click that doesn't put the caret in the nearest text. */}
    <h1 style={{ height: 400, userSelect: "none" }}>Design</h1>
    <main>
      <MentionModelsContext value={params.has("model") ? catalog : undefined}>
        <conversation.ui.Composer
          scope={scope}
          session={session}
          channelId="design"
          channelName="design"
        />
      </MentionModelsContext>
    </main>
  </ToastProvider>,
);
import.meta.hot?.dispose(() => {
  lifetime.abort();
  library.dispose();
  void runtime.dispose();
  void root.fiber.dispose();
});
