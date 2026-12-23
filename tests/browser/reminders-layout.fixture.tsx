import { apply as applyReminders } from "../../src/bundled/reminders";
import { PageNavigation } from "../../src/app/shell/PageNavigation";
import type { Page, RegisteredPage } from "../../src/features/pages/service";
import { useState, useSyncExternalStore } from "react";
import { RemindMenu } from "../../src/bundled/reminders/RemindMenu";
import type { ChannelMessage } from "../../src/features/relay/contracts";
import type { RelaySession } from "../../src/features/relay/session";
import { Button } from "../../src/shared/design-system/ui/Button";
import { Dialog } from "../../src/shared/design-system/ui/Dialog";
import {
  MenuPopup,
  MenuRoot,
  MenuTrigger,
} from "../../src/shared/design-system/ui/Menu";
import { ToastProvider } from "../../src/shared/design-system/ui/Toast";
import { createRoot } from "react-dom/client";
import { RemindersPage } from "../../src/bundled/reminders/RemindersPage";
import {
  createReminders,
  type Reminder,
  type RemindersState,
  type ReminderTarget,
} from "../../src/features/relay/reminders";
import type { RelayEvent } from "../../src/features/relay/events";
import type { RelayData } from "../../src/features/relay/service";
import type { Navigation } from "../../src/features/navigation/controller";
import "@fontsource-variable/inter/wght.css";
import "../../src/shared/styles/globals.css";

// The real Reminders page in a content region of `?width=` pixels, with one
// ordinary reminder and one whose note is a single unbroken word. `?completed`
// adds done and dismissed items to delete or clear.
const params = new URLSearchParams(location.search);
const width = Number(params.get("width")) || 900;
const demo = params.has("demo");
const dock = params.has("rows");
if (dock) {
  document.documentElement.dataset.colorMode = params.get("theme") ?? "dark";
  document.documentElement.dataset.accent = "bee";
  document.documentElement.dataset.fontSize = params.get("font") ?? "default";
}
document.documentElement.classList.toggle(
  "dark",
  params.get("theme") === "dark",
);
if (params.has("large")) document.documentElement.style.fontSize = "200%";
const viewer = "a".repeat(64);
const now = Math.floor(Date.now() / 1000);
const target = (id: string) => ({
  eventId: id.repeat(64),
  channelId: "c",
  preview: "Follow up on the release checklist before the review",
  authorPubkey: viewer,
});
const initialState: RemindersState = Object.freeze({
  status: "ready" as const,
  hydrated: true,
  reminders: [
    {
      id: "ordinary",
      eventId: "e1",
      createdAt: now,
      // Exercise an older year's full date in the narrow-layout regression.
      notBefore: now - (demo ? 60 : 400 * 86400),
      status: "pending" as const,
      target: target("b"),
      label: "to-do",
    },
    {
      id: "unbroken",
      eventId: "e2",
      createdAt: now,
      notBefore: now + 3600,
      status: "pending" as const,
      target: target("c"),
      note: demo
        ? "Check in with the team after the rollout."
        : "x".repeat(2000),
    },
    ...(demo
      ? [
          {
            id: "copy",
            eventId: "e3",
            createdAt: now,
            notBefore: now + 7200,
            status: "pending" as const,
            target: { ...target("d"), preview: "Review the launch copy" },
          },
          {
            id: "designs",
            eventId: "e4",
            createdAt: now,
            notBefore: now + 10800,
            status: "pending" as const,
            target: { ...target("e"), preview: "Share the final designs" },
            label: "to-do",
          },
          {
            id: "runbook",
            eventId: "e5",
            createdAt: now - 60,
            status: "pending" as const,
            target: {
              ...target("f"),
              preview: "Rollback runbook for the relay deploy window",
            },
            label: "keep",
          },
        ]
      : []),
    ...(params.has("completed")
      ? [
          {
            id: "notes",
            eventId: "e6",
            createdAt: now - 600,
            status: "done" as const,
            target: { ...target("1"), preview: "Send the meeting notes" },
            label: "to-do",
          },
          {
            id: "budget",
            eventId: "e7",
            createdAt: now - 3600,
            status: "cancelled" as const,
            target: {
              ...target("2"),
              preview: "Budget review moved to Friday",
            },
          },
          {
            id: "access",
            eventId: "e8",
            createdAt: now - 86400,
            status: "done" as const,
            target: { ...target("3"), preview: "Request staging access" },
            label: "follow-up",
          },
        ]
      : []),
  ],
});
const channelList = Object.freeze({
  status: "ready",
  channels: [{ id: "c", name: "release-planning", channelType: "stream" }],
});
const profiles = new Map([[viewer, { name: "Ada Lovelace" }]]);
// The page runs on the real reminders store. This stands in for the relay, with
// plaintext content in place of encryption, and the demo bar counts the
// deletions that reach it.
const seed: readonly Reminder[] = dock
  ? Array.from({ length: Number(params.get("count") ?? 1) }, (_, i) => ({
      ...(initialState.reminders[0] as Reminder),
      id: `due-${i}`,
      eventId: `due-${i}`,
    }))
  : initialState.reminders;
const savedEvent = (item: Reminder) =>
  ({
    id: item.eventId,
    pubkey: viewer,
    kind: 30300,
    created_at: item.createdAt,
    tags: [
      ["d", item.id],
      ...(item.notBefore === undefined
        ? []
        : [["not_before", String(item.notBefore)]]),
    ],
    content: JSON.stringify({
      status: item.status,
      target: item.target,
      note: item.note,
      label: item.label,
    }),
    sig: "",
  }) as unknown as RelayEvent;
const savedId = (event: RelayEvent) =>
  event.tags.find(([name]) => name === "d")?.[1];
let stored = seed.map(savedEvent);
let signed = 0;
let deletesSent = 0;
const sentListeners = new Set<() => void>();
const store = createReminders({
  viewer,
  signal: new AbortController().signal,
  host: {
    decode: async (events) =>
      events.map((event) => ({
        eventId: event.id,
        content: JSON.parse(event.content),
      })),
    sign: async ({ d, createdAt, notBefore, expiration, content }) =>
      ({
        id: `signed-${++signed}`,
        pubkey: viewer,
        kind: 30300,
        created_at: createdAt,
        tags: [
          ["d", d],
          ...(notBefore === undefined
            ? []
            : [["not_before", String(notBefore)]]),
          ...(expiration === undefined
            ? []
            : [["expiration", String(expiration)]]),
        ],
        content: JSON.stringify(content),
        sig: "",
      }) as unknown as RelayEvent,
    signDeletion: async ({ d, createdAt }) =>
      ({
        id: `deletion-${++signed}`,
        pubkey: viewer,
        kind: 5,
        created_at: createdAt,
        tags: [
          ["a", `30300:${viewer}:${d}`],
          ["k", "30300"],
        ],
        content: "",
        sig: "",
      }) as unknown as RelayEvent,
  },
  query: async () => stored,
  publish: async (event) => {
    if (event.kind === 5) {
      const coordinate = event.tags.find(([name]) => name === "a")?.[1];
      stored = stored.filter(
        (saved) => `30300:${viewer}:${savedId(saved)}` !== coordinate,
      );
      deletesSent += 1;
      for (const listener of sentListeners) listener();
    } else {
      // Addressable: a newer version replaces the one before.
      stored = [
        ...stored.filter((saved) => savedId(saved) !== savedId(event)),
        event,
      ];
    }
  },
});
void store.recover();
const reminders = store.capability;
const subscribeSent = (listener: () => void) => {
  sentListeners.add(listener);
  return () => {
    sentListeners.delete(listener);
  };
};
const connection = {
  status: "ready",
  scope: `https://community.example:${viewer}`,
  viewer,
  session: {
    reminders,
    channels: {
      ensureList: () => () => {},
      subscribeList: () => () => {},
      list: () => channelList,
    },
    profiles: {
      snapshot: () => profiles,
      subscribe: () => () => {},
      ensure: () => Promise.resolve(),
    },
    media: (url: string) => url,
  },
};
const relay = {
  snapshot: () => connection,
  subscribe: () => () => {},
} as unknown as RelayData;

// Capture the real plugin's contribution. Effects are not started: this fixture
// controls the relay boundary and has no notification or background-timer work.
const pages: RegisteredPage[] = [];
if (dock) {
  applyReminders({
    relay,
    pages: {
      register(page: Page) {
        pages.push({
          ...page,
          key: `buzz.reminders/${page.id}`,
          pluginId: "buzz.reminders",
          revision: "fixture",
        });
      },
    },
    notifications: { register: () => ({ submit: async () => {} }) },
    conversation: { registerMessageAction() {} },
    // No decisions provider here, so new saves stay unlabeled.
    inject() {},
    effect() {},
  } as unknown as Parameters<typeof applyReminders>[0]);
}

if (dock) {
  pages.push({
    id: "pages",
    title: "Pages",
    component: () => null,
    key: "fixture/pages",
    pluginId: "fixture",
    revision: "fixture",
  });
}

function DockPreview() {
  const [selected, select] = useState(
    params.has("inactive") ? "other" : pages[0].key,
  );
  return (
    <div className="shell-background flex h-screen pt-2">
      <nav
        aria-label="Pages"
        className="flex flex-col"
        style={{ width: 260, padding: 8 }}
      >
        <PageNavigation pages={pages} selected={selected} onSelect={select} />
      </nav>
      <main className="flex-1 bg-panel" />
    </div>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
/** The message menu's Remind me submenu, on a demo button. */
function RemindButton({
  message,
  children,
}: {
  message: ReminderTarget;
  children: string;
}) {
  return (
    <MenuRoot>
      <MenuTrigger render={<Button size="sm">{children}</Button>} />
      <MenuPopup>
        <RemindMenu
          message={
            {
              id: message.eventId,
              channelId: message.channelId,
              authorId: message.authorPubkey,
              content: message.preview,
            } as ChannelMessage
          }
          session={connection.session as unknown as RelaySession}
        />
      </MenuPopup>
    </MenuRoot>
  );
}

function Preview() {
  const [source, setSource] = useState<ReminderTarget>();
  const [conversation, setConversation] = useState(false);
  const sent = useSyncExternalStore(subscribeSent, () => deletesSent);
  return (
    <div className="flex flex-col" style={{ width, height: "100vh" }}>
      {demo && (
        <div className="flex flex-wrap items-center gap-2 p-4">
          <RemindButton message={target("b")}>Set a reminder</RemindButton>
          <Button size="sm" variant="ghost" onClick={() => location.reload()}>
            Reset demo
          </Button>
          <span className="text-caption text-subtle">
            Interactive demo · resets on reload
          </span>
          <span className="text-caption text-subtle">Deletes sent: {sent}</span>
        </div>
      )}
      {source && (
        <Dialog
          open
          onOpenChange={(open) => !open && setSource(undefined)}
          title="#release-planning"
          description={
            conversation ? "Demo conversation" : "Demo source message"
          }
          actions={<RemindButton message={source}>Remind me</RemindButton>}
        >
          <div className="flex flex-col gap-4">
            {(conversation
              ? initialState.reminders.flatMap((item) =>
                  item.target ? [item.target] : [],
                )
              : [source]
            ).map((message) => (
              <div key={message.eventId} className="flex flex-col gap-2">
                <span className="text-label">Ada Lovelace</span>
                <p className="text-body">{message.preview}</p>
              </div>
            ))}
          </div>
        </Dialog>
      )}
      <div className="min-h-0 flex-1">
        <RemindersPage
          relay={relay}
          navigator={
            {
              open: async (link) => {
                const message =
                  link.kind === "conversation"
                    ? reminders
                        .snapshot()
                        .reminders.find((item) =>
                          link.messageId
                            ? item.target?.eventId === link.messageId
                            : item.target?.channelId === link.channelId,
                        )?.target
                    : undefined;
                if (!message) return { status: "failed", reason: "not-found" };
                setConversation(
                  link.kind === "conversation" && !link.messageId,
                );
                setSource(message);
                return { status: "opened" };
              },
            } as Navigation
          }
          clock={{ subscribe: () => () => {}, read: () => now }}
        />
      </div>
    </div>
  );
}
createRoot(root).render(
  <ToastProvider>{dock ? <DockPreview /> : <Preview />}</ToastProvider>,
);
