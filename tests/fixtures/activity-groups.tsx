import { ChannelHeaderMenu } from "../../src/bundled/channels/ChannelHeaderMenu";
// Real timeline and Virtua, with local data and no broker or live credentials.
import { createRoot } from "react-dom/client";
import { useMemo, useState, useRef, type ReactNode } from "react";
import { setThreadTitlePresentation } from "../../src/features/messages/thread-title-preference";
import { ChannelTimeline } from "../../src/features/messages/ChannelTimeline";
import { MessageManagement } from "../../src/features/messages/MessageManagement";
import { profilePanelKey } from "../../src/features/profiles/target";
import type { ReadTarget } from "../../src/features/relay/read-state-model";
import { createRelaySession } from "../../src/features/relay/session";
import {
  keypair,
  metadata,
  profile,
  roster,
} from "../../src/features/relay/testing";
import type {
  ChannelMessage,
  ChannelWindow,
} from "../../src/features/relay/contracts";
import type { ConversationExtensions } from "../../src/features/conversation/contracts";
import {
  CalendarIcon,
  CloudIcon,
  FlagIcon,
} from "../../src/shared/design-system/icons";
import { Button } from "../../src/shared/design-system/ui/Button";
import { useKeyboardFocusVisibility } from "../../src/shared/design-system/useKeyboardFocusVisibility";
import styles from "../../src/features/messages/Messages.module.css";
import "../../src/shared/styles/globals.css";
import { createAppearance } from "../../src/shared/theme/service";

const relayed = new URLSearchParams(location.search).get("relayed");
const cards = new URLSearchParams(location.search).has("cards");
const titles = new URLSearchParams(location.search).has("thread-title");
const gutter = new URLSearchParams(location.search).has("gutter");
const notices = new URLSearchParams(location.search).get("notices");
const splitDays = new URLSearchParams(location.search).has("split-days");
const tailHistory = new URLSearchParams(location.search).has("tail-history");
// Peer rows from this ID on are unread, so the New messages line lands there.
const newMessages = new URLSearchParams(location.search).get("new-messages");
// A one-line relayed row follows the viewer's titles, under a thread summary.
const relayedNeighbor = new URLSearchParams(location.search).has(
  "relayed-neighbor",
);
// A viewer bubble and title just before the first unread message.
const viewerMark = new URLSearchParams(location.search).has("viewer-mark");
// A plugin gutter mark with a destination claims the third title.
const reviewMark = new URLSearchParams(location.search).has("review-mark");
// Earlier history above a gutter mark on the newest message.
const endMark = new URLSearchParams(location.search).has("end-mark");
// Live arrival controls & sample peer profiles for arrival preview journeys.
const liveArrivals = new URLSearchParams(location.search).has("live-arrivals");
// Left-side gutter mark below a reply summary and directly above a divider.
const dividerMarks = new URLSearchParams(location.search).get("divider-marks");
// Follows the system scheme, so its screenshots can show both themes.
const appearance = titles ? createAppearance() : undefined;
const viewer = keypair();
const relay = keypair();
const agentKey = keypair();
const peerTwoKey = keypair();
const source = "source";
const sourceDetails = metadata(
  relay,
  source,
  "quarterly-infrastructure-planning-and-roadmap-review-for-all-teams",
);
const sourceRoster = roster(relay, source, [viewer.pubkey]);
const sampleThumb =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 36 36'%3E%3Crect width='36' height='36' rx='6' fill='%234f46e5'/%3E%3Ccircle cx='13' cy='13' r='4' fill='%23ffffff' fill-opacity='0.85'/%3E%3Cpath d='M4 28l9-9 6 6 5-5 8 8v4H4z' fill='%23ffffff' fill-opacity='0.6'/%3E%3C/svg%3E";
const fixtureProfiles =
  liveArrivals || notices || cards
    ? [
        profile(viewer, { name: "Jordan" }),
        profile(agentKey, { name: "Avery", is_agent: true }),
        profile(peerTwoKey, { name: notices ? "Morgan Longfellow" : "Morgan" }),
      ]
    : [];
const owner = createRelaySession({
  viewer: viewer.pubkey,
  relayAuthor: relay.pubkey,
  media: (url) =>
    liveArrivals && url.startsWith("data:image/") ? url : undefined,
  query: async (filters) =>
    filters.flatMap((filter) =>
      [sourceDetails, sourceRoster, ...fixtureProfiles].filter((event) =>
        filter.kinds?.includes(event.kind),
      ),
    ),
});
if (liveArrivals || notices || cards) {
  void owner.session.profiles.ensure(
    [viewer.pubkey, agentKey.pubkey, peerTwoKey.pubkey],
    "foreground",
  );
}
if (relayed !== null || relayedNeighbor) owner.session.channels.ensureList();
const unreadFrom = (rows: readonly ChannelMessage[]) => {
  const target =
    newMessages ?? (dividerMarks === "unread" ? "2".repeat(64) : null);
  const first = rows.findIndex((row) => row.id === target);
  return new Set(first < 0 ? [] : rows.slice(first).map((row) => row.id));
};
let unreadIds = new Set<string>();
let currentWindow: ChannelWindow = {
  channelId: "solo",
  rows: [],
  status: "loading",
  hasMore: false,
  loadingOlder: false,
  freshness: "cached",
  error: undefined,
};
const channelList = {
  status: "ready" as const,
  channels: [{ id: "solo", name: "Example channel", members: [viewer.pubkey] }],
};
// Stores hand React the same snapshot until it changes.
const unreadSnapshot = {
  target: { kind: "channel" as const, channelId: "solo" },
  observedCount: 1,
  attentionCount: 0,
  coverage: "observed" as const,
  freshness: "observed" as const,
  manual: "none" as const,
};
const unreadThread = {
  ...unreadSnapshot,
  target: {
    kind: "thread" as const,
    channelId: "solo",
    rootId: "1".repeat(64),
  },
  observedCount: 3,
};
const unreadSync = {
  ...owner.session.unread.sync(),
  completeness: "snapshot" as const,
};
const hasUnreadBoundary = newMessages !== null || dividerMarks === "unread";
const session = !hasUnreadBoundary
  ? owner.session
  : {
      ...owner.session,
      channels: {
        ...owner.session.channels,
        window: () => currentWindow,
        list: () => channelList,
        subscribeList: () => () => {},
      },
      unread: {
        ...owner.session.unread,
        enterChannel: async () => {},
        snapshot: (target: ReadTarget) => {
          if (target.kind !== "thread") return unreadSnapshot;
          return target.rootId === unreadThread.target.rootId
            ? unreadThread
            : owner.session.unread.snapshot(target);
        },
        sync: () => unreadSync,
        attention: (_channel: string, id: string) => ({
          status: "eligible" as const,
          unread: unreadIds.has(id),
          viewing: false,
        }),
      },
    };
const agent = agentKey.pubkey;
const peerTwo = peerTwoKey.pubkey;
const update = (index: number, activity = true): ChannelMessage => ({
  id: `activity-${index}`,
  channelId: "solo",
  authorId: agent,
  ...(activity ? { audience: "agents" } : {}),
  createdAt: 1792152000 + index + (splitDays && index >= 3 ? 86400 : 0),
  content: `Activity update ${index}. Checked the conversation layout and kept the history available.\n\nThe expanded details explain what changed and why. They stay readable while the surrounding space opens.\n\nLinks, attachments and message actions continue to use the normal message renderer.`,
  mentions: [],
  attachments: [],
  reactions: [],
  replyCount: 0,
  participants: [],
});
const notice = (index: number, target: string): ChannelMessage => ({
  ...update(index, false),
  id: `notice-${index}`,
  content: "",
  membership: { type: "member_joined", actor: viewer.pubkey, target },
});
const note = "The complete handoff remains readable when this preview opens.";
function cardExtensions(): ConversationExtensions {
  const listeners = new Set<() => void>();
  let pending = true;
  const messages = [
    {
      id: "forecast",
      key: "weather/forecast",
      pluginId: "weather",
      revision: "one",
      title: "Forecast",
      matches: (message: ChannelMessage) => message.messageData === "weather",
      minimized: { title: () => "Clear skies on Saturday", badge: CloudIcon },
      component: () => <div>Sunny from 9 am to 4 pm. High of 72°F.</div>,
    },
    {
      id: "invitation",
      key: "calendar/invitation",
      pluginId: "calendar",
      revision: "one",
      title: "Invitation",
      matches: (message: ChannelMessage) => message.messageData === "calendar",
      minimized: {
        title: () => "Saturday picnic at noon",
        badge: CalendarIcon,
      },
      component: () => (
        <div>
          <strong>Saturday picnic at noon</strong>
          <p>Meet by the boathouse. Bring a blanket.</p>
          {pending && (
            <Button
              onClick={() => {
                pending = false;
                for (const listener of listeners) listener();
              }}
            >
              Accept invitation
            </Button>
          )}
        </div>
      ),
    },
  ];
  const policies = [
    {
      id: "invitees",
      key: "calendar/invitees",
      pluginId: "calendar",
      revision: "one",
      keepExpanded: ({
        message,
        viewer,
      }: {
        message: ChannelMessage;
        viewer: string | undefined;
      }) => pending && !!viewer && message.mentions.includes(viewer),
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
  ];
  const none = [] as const;
  const empty = { snapshot: () => none, subscribe: () => () => {} };
  return {
    tools: empty,
    inline: empty,
    messages: { ...empty, snapshot: () => messages },
    minimizationPolicies: { ...empty, snapshot: () => policies },
  };
}

const cardRows: ChannelMessage[] = [
  {
    ...update(0, false),
    authorId: peerTwo,
    content: "How does Saturday look for a picnic?",
  },
  {
    ...update(1, false),
    id: unreadThread.target.rootId,
    replyCount: 4,
    threadTitle: true,
    messageData: "weather",
    content: "Saturday forecast\nSunny and warm.",
  },
  {
    ...update(2, false),
    authorId: viewer.pubkey,
    content: "Perfect. Let’s meet at the lake.",
  },
  {
    ...update(3, false),
    authorId: peerTwo,
    threadTitle: true,
    messageData: "calendar",
    mentions: [viewer.pubkey],
    content: "Picnic\nSaturday at noon.",
  },
  {
    ...update(4, false),
    authorId: peerTwo,
    content: "I’ll bring sandwiches and fruit.",
  },
];

if (cards) setThreadTitlePresentation(session.scope, "solo", "gutter");

function Fixture() {
  useKeyboardFocusVisibility();
  const menuTrigger = useRef<HTMLButtonElement>(null);
  const [opened, setOpened] = useState<string>();
  const extensions = useMemo<ConversationExtensions | undefined>(() => {
    if (cards) return cardExtensions();
    if (!reviewMark) return undefined;
    const entries = [
      {
        id: "review",
        key: "fixture/review",
        pluginId: "fixture",
        revision: "one",
        title: "Review",
        matches: (message: ChannelMessage) =>
          message.content === "Third title" ||
          message.content.startsWith("Review:"),
        badge: FlagIcon,
        open: (message: ChannelMessage) => {
          setOpened(`review ${message.id}`);
          return true;
        },
      },
    ];
    const none = [] as const;
    const empty = { snapshot: () => none, subscribe: () => () => {} };
    return {
      inline: empty,
      tools: empty,
      gutterMarks: { snapshot: () => entries, subscribe: () => () => {} },
    };
  }, []);
  const [rows, setRows] = useState<ChannelMessage[]>(
    dividerMarks
      ? [
          {
            ...update(0, false),
            id: "5".repeat(64),
            content: "Peer message with an active thread",
            replyCount: 42,
            participants: [agent, owner.session.viewer],
          },
          {
            ...update(1, false),
            id: "1".repeat(64),
            authorId: agent,
            content: "Upper left-side title above divider",
            threadTitle: true,
          },
          {
            ...update(2, false),
            id: "2".repeat(64),
            authorId: agent,
            createdAt: 1792152000 + 2 + (dividerMarks === "day" ? 86400 : 0),
            content: "Lower left-side title below divider",
            threadTitle: true,
          },
          {
            ...update(4, false),
            id: "4".repeat(64),
            createdAt: 1792152000 + 4 + (dividerMarks === "day" ? 86400 : 0),
            content: "The surrounding conversation continues here.",
          },
        ]
      : titles
        ? [
            ...(tailHistory || endMark
              ? Array.from({ length: 80 }, (_, i) => ({
                  ...update(i - 80, false),
                  content: `Earlier message ${i}`,
                }))
              : []),
            {
              ...update(0, false),
              content: "Ordinary chat message",
              ...(relayedNeighbor
                ? {
                    id: "5".repeat(64),
                    replyCount: 11,
                    participants: [agent, owner.session.viewer],
                  }
                : {}),
            },
            {
              ...update(1, false),
              // Thread read state is keyed by event ID.
              id: "1".repeat(64),
              authorId: owner.session.viewer,
              content: `Thread title fixture. ${"A long title needs to fit the line. ".repeat(6)}`,
              threadTitle: true,
              replyCount: 4,
              participants: [agent, owner.session.viewer],
            },
            ...(notices === "multiple" ? [notice(1, agent)] : []),
            {
              ...update(2, false),
              id: "2".repeat(64),
              authorId: owner.session.viewer,
              ...(viewerMark
                ? {
                    content: "The draft is ready.",
                    threadTitle: false,
                    reactions: [],
                  }
                : {
                    content: "Second thread title",
                    threadTitle: true,
                    reactions: [
                      {
                        content: "🎉",
                        events: [{ id: "3".repeat(64), authorId: agent }],
                      },
                    ],
                  }),
            },
            ...(notices ? [notice(splitDays ? 3 : 2, peerTwo)] : []),
            ...(gutter
              ? [
                  {
                    ...update(3, false),
                    ...(relayedNeighbor || viewerMark
                      ? { authorId: owner.session.viewer }
                      : {}),
                    threadTitle: true,
                    content: "Third title",
                  },
                  ...(endMark
                    ? []
                    : [
                        relayedNeighbor
                          ? {
                              ...update(4, false),
                              id: "4".repeat(64),
                              authorId: owner.session.viewer,
                              content:
                                "WORKER REPORT: candidate ready for review. The checks passed and the branch is up to date.",
                              relayedFrom: {
                                agent,
                                channelId: source,
                                verified: true,
                              },
                              replyCount: 2,
                              participants: [agent],
                            }
                          : {
                              ...update(4, false),
                              id: "4".repeat(64),
                              content:
                                "The surrounding conversation continues here.",
                              ...(viewerMark
                                ? {
                                    content:
                                      "Thanks for sharing.\nI added a few comments.\nLet’s discuss.",
                                    replyCount: 1,
                                    participants: [owner.session.viewer],
                                  }
                                : {}),
                            },
                      ]),
                ]
              : []),
          ]
        : relayed !== null
          ? [
              {
                ...update(0, false),
                content: "Ordinary chat message",
              },
              {
                ...update(1, false),
                authorId: owner.session.viewer,
                content: `Relayed fixture update. ${"A long preview needs to fit the chat. ".repeat(9)}\n\n${note}`,
                relayedFrom: { agent, channelId: source, verified: true },
              },
              ...(relayed === "group"
                ? [
                    {
                      ...update(2, false),
                      authorId: owner.session.viewer,
                      content: "Second relayed fixture update.",
                      relayedFrom: { agent, channelId: source, verified: true },
                    },
                  ]
                : []),
            ]
          : Array.from({ length: 16 }, (_, index) => update(index)),
  );
  const channelWindow = useMemo(
    () => ({
      channelId: "solo",
      rows: cards ? cardRows : rows,
      status: "ready" as const,
      hasMore: false,
      loadingOlder: false,
      freshness: "verified" as const,
      error: undefined,
    }),
    [rows],
  );
  // The visit and unread evidence follow the rows the fixture shows.
  currentWindow = channelWindow;
  unreadIds = unreadFrom(channelWindow.rows);
  // Only the New messages case owns a visit; other cases keep a bare timeline.
  const wrap = (timeline: ReactNode) =>
    !hasUnreadBoundary ? (
      timeline
    ) : (
      <MessageManagement session={session} channelId="solo">
        {timeline}
      </MessageManagement>
    );
  const [inlineTarget, setTarget] = useState<{
    messageId: string;
    signal: AbortSignal;
  }>();
  const arrivalSeq = useRef(100);
  const appendLiveRow = (overrides: Partial<ChannelMessage>) => {
    const seq = ++arrivalSeq.current;
    setRows((current) => [
      ...current,
      {
        ...update(seq, false),
        id: `live-${seq}`,
        createdAt: 1792153000 + seq,
        ...overrides,
      },
    ]);
  };
  return (
    <main
      style={{
        height: "100dvh",
        display: "flex",
        flexDirection: "column",
        padding: 24,
        gap: 8,
      }}
    >
      {cards && (
        <nav style={{ display: "flex", gap: 8 }}>
          <Button
            onClick={() =>
              setThreadTitlePresentation(session.scope, "solo", "gutter")
            }
          >
            Gutter marks
          </Button>
          <Button
            onClick={() =>
              setThreadTitlePresentation(session.scope, "solo", "rows")
            }
          >
            Compact rows
          </Button>
        </nav>
      )}
      <nav
        hidden={cards}
        style={{ display: cards ? "none" : "flex", gap: 8, flexWrap: "wrap" }}
      >
        {gutter && (
          <>
            <Button onClick={() => appearance?.setDensity("default")}>
              Bubbles
            </Button>
            <Button onClick={() => appearance?.setDensity("compact")}>
              Compact
            </Button>
            {notices === "multiple" && (
              <Button
                onClick={() =>
                  setTarget({
                    messageId: "notice-1",
                    signal: new AbortController().signal,
                  })
                }
              >
                Visit notice
              </Button>
            )}
            {liveArrivals && (
              <>
                {notices && (
                  <Button
                    onClick={() =>
                      appendLiveRow({
                        content: "",
                        membership: {
                          type: "member_joined",
                          actor: viewer.pubkey,
                          target: peerTwo,
                        },
                      })
                    }
                  >
                    Add member
                  </Button>
                )}
                {notices && (
                  <Button
                    onClick={() =>
                      appendLiveRow({
                        content: "",
                        membership: {
                          type: "member_removed",
                          actor: viewer.pubkey,
                          target: agent,
                        },
                      })
                    }
                  >
                    Remove member
                  </Button>
                )}
                {notices && (
                  <Button
                    onClick={() =>
                      setRows((current) =>
                        current.filter(
                          (row) =>
                            !row.threadTitle || !row.id.startsWith("live-"),
                        ),
                      )
                    }
                  >
                    Remove title
                  </Button>
                )}
                {notices && (
                  <Button
                    onClick={() =>
                      setRows((current) =>
                        current.map((row) => {
                          if (!row.id.startsWith("live-") || row.membership)
                            return row;
                          const { threadTitle, ...message } = row;
                          return threadTitle
                            ? message
                            : { ...message, threadTitle: true };
                        }),
                      )
                    }
                  >
                    Toggle live title
                  </Button>
                )}
                <Button
                  onClick={() =>
                    appendLiveRow({
                      authorId: agent,
                      threadTitle: true,
                      content: "Review: Verify arrival preview motion polish",
                    })
                  }
                >
                  Arrive short
                </Button>
                <Button
                  onClick={() =>
                    appendLiveRow({
                      authorId: peerTwo,
                      threadTitle: true,
                      threadTitleFromEdit: true,
                      content:
                        "Release checklist and preview screenshots\nAttached light and dark captures for the gutter mark callout.",
                      attachments: [
                        {
                          url: sampleThumb,
                          kind: "image",
                          name: "preview-frame.png",
                        },
                      ],
                    })
                  }
                >
                  Arrive bounded
                </Button>
                <Button
                  onClick={() => {
                    appendLiveRow({
                      authorId: agent,
                      threadTitle: true,
                      content: "Review: First burst update in the seam",
                    });
                    setTimeout(
                      () =>
                        appendLiveRow({
                          authorId: peerTwo,
                          threadTitle: true,
                          content: "Second burst update from another member",
                        }),
                      260,
                    );
                    setTimeout(
                      () =>
                        appendLiveRow({
                          authorId: agent,
                          threadTitle: true,
                          threadTitleFromEdit: true,
                          content:
                            "Review: Third burst update with attachment\nIncludes the verification capture for review.",
                          attachments: [
                            {
                              url: sampleThumb,
                              kind: "image",
                              name: "burst-capture.png",
                            },
                          ],
                        }),
                      520,
                    );
                  }}
                >
                  Arrive burst
                </Button>
                <Button
                  onClick={() =>
                    appendLiveRow({
                      authorId: viewer.pubkey,
                      threadTitle: true,
                      content: "Viewer thread title on right gutter",
                    })
                  }
                >
                  Arrive own
                </Button>
                {relayedNeighbor && (
                  <Button
                    onClick={() =>
                      appendLiveRow({
                        authorId: viewer.pubkey,
                        content: "Checks passed",
                        relayedFrom: {
                          agent,
                          channelId: source,
                          verified: true,
                        },
                      })
                    }
                  >
                    Arrive relay
                  </Button>
                )}
                <Button
                  onClick={() =>
                    appendLiveRow({
                      authorId: peerTwo,
                      content: "New chat bubble between gutter seams.",
                    })
                  }
                >
                  Arrive chat
                </Button>
              </>
            )}
            <ChannelHeaderMenu
              session={owner.session}
              channel={{
                id: "solo",
                name: "Example channel",
                channelType: "stream",
                members: [viewer.pubkey],
                readOnly: true,
              }}
              trigger={menuTrigger}
              openDetails={() => {}}
            />
            <Button
              onClick={() =>
                setRows([
                  ...Array.from({ length: 80 }, (_, i) => ({
                    ...update(i - 80, false),
                    content: `Earlier message ${i}`,
                  })),
                  ...rows,
                  ...Array.from({ length: 80 }, (_, i) => ({
                    ...update(i + 5, false),
                    content: `Later message ${i}`,
                  })),
                ])
              }
            >
              Surround with history
            </Button>
            {tailHistory && (
              <Button
                onClick={() =>
                  setRows([
                    ...rows,
                    ...Array.from({ length: 80 }, (_, i) => ({
                      ...update(rows.length + i, false),
                      content: `Incoming message ${i}`,
                    })),
                  ])
                }
              >
                Receive messages
              </Button>
            )}
          </>
        )}

        <Button
          onClick={() =>
            setRows([
              ...rows,
              update(Number(rows.at(-1)?.id.split("-").at(-1) ?? -1) + 1),
            ])
          }
        >
          Append update
        </Button>
        <Button
          onClick={() =>
            setTarget({
              messageId: gutter ? "2".repeat(64) : "activity-0",
              signal: new AbortController().signal,
            })
          }
        >
          Visit first update
        </Button>
        <Button onClick={() => setRows([update(-1), ...rows])}>
          Prepend history
        </Button>
      </nav>
      {opened && (
        <output style={{ overflowWrap: "anywhere" }}>
          {opened.startsWith("profile ")
            ? `Opened ${opened}`
            : `Opened thread ${opened}`}
        </output>
      )}
      <div
        className={styles.thread}
        data-overlay-boundary={liveArrivals ? "" : undefined}
        style={{ flex: 1, minHeight: 0 }}
      >
        {wrap(
          <ChannelTimeline
            transient
            viewer={viewer.pubkey}
            channelId="solo"
            scope={gutter ? owner.session.scope : "activity-groups-fixture"}
            queries={session}
            marksRead={!hasUnreadBoundary}
            startsThreads={!new URLSearchParams(location.search).has("solo")}
            chatPresentation={!gutter}
            extensions={extensions}
            inlineTarget={inlineTarget}
            window={channelWindow}
            canOpenLink={() => !!notices}
            onOpenLink={(url) => {
              if (!notices) return false;
              const id = profilePanelKey(url);
              if (!id) return false;
              setOpened(
                `profile ${session.profiles.snapshot().get(id)?.name ?? id}`,
              );
              return true;
            }}
            {...(titles
              ? {
                  onOpenThread: (_id: string, rootId: string) =>
                    setOpened(rootId),
                }
              : {})}
          />,
        )}
      </div>
      {liveArrivals && (
        <div
          data-fixture-composer=""
          style={{
            flex: "none",
            height: 44,
            borderRadius: 20,
            border: "1px solid var(--border-standard)",
            background: "var(--surface-composer)",
            display: "flex",
            alignItems: "center",
            padding: "0 8px 0 16px",
            gap: 8,
          }}
        >
          <input
            type="text"
            readOnly
            aria-label="Message composer"
            placeholder="Message #example-channel"
            style={{
              flex: 1,
              border: 0,
              background: "transparent",
              color: "var(--text-metadata)",
              outline: "none",
            }}
          />
          <Button type="button">Send</Button>
        </div>
      )}
    </main>
  );
}
const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(<Fixture />);
