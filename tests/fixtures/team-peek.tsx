// A sent message's team tag, over made-up agents. Nothing is read from
// a relay: the session below serves fixed profiles and presence.
//   ?members=1..32  how many agents the tag named (default 5)
//   ?notified=0..32 how many of them the message notified (default all)
//   ?theme=dark
import { createRoot } from "react-dom/client";
import { MessageMarkdown } from "../../src/features/messages/MessageMarkdown";
import { emptyReferenceDirectory } from "../../src/features/messages/ReferenceText";
import type { RelaySession } from "../../src/features/relay/session";
import "../../src/shared/styles/globals.css";

const params = new URLSearchParams(location.search);
document.documentElement.classList.toggle(
  "dark",
  params.get("theme") === "dark",
);
const count = Math.max(1, Math.min(32, Number(params.get("members")) || 5));
const notified = Number(params.get("notified") ?? count);
const names = [
  "Juni",
  "Carmen",
  "Thumb Thumb",
  "Floop",
  "Minion",
  "Gadget keeper of the very long name",
  "Machete",
  "Felix",
];
const faces = ["🦊", "🐙", "🦉", "🐝", "🦕", "🐢", "🦜", "🐳"];
const colors = [
  "#7c5cff",
  "#ff7a59",
  "#2fb67c",
  "#3aa0ff",
  "#ff5ca8",
  "#e6a700",
  "#6fbf3b",
  "#5b6cff",
];
const key = (index: number) => (index + 1).toString(16).padStart(64, "0");
// The one inline picture format avatars accept: an emoji on a colour.
const art = (index: number) =>
  `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512"><rect width="512" height="512" rx="256" fill="${colors[index % colors.length]}"/><text x="50%" y="56%" dominant-baseline="middle" text-anchor="middle" font-size="258">${faces[index % faces.length]}</text></svg>`,
  )}`;
const members = Array.from({ length: count }, (_, index) => key(index));
// The third agent's profile never loads; every fourth has no picture.
const profiles = new Map(
  members.flatMap((pubkey, index) =>
    index === 2
      ? []
      : [
          [
            pubkey,
            {
              name:
                index < names.length
                  ? (names[index] as string)
                  : `${names[index % names.length]} ${Math.floor(index / names.length) + 1}`,
              isAgent: true as const,
              ...(index % 4 === 3 ? {} : { picture: art(index) }),
            },
          ] as const,
        ],
  ),
);
// As a send writes them; the third is bound by a name the agent library has.
const written = (pubkey: string, index: number) =>
  `@${profiles.get(pubkey)?.name ?? names[index]}`;
const directory = {
  ...emptyReferenceDirectory,
  agents: members.slice(2, 3).map((pubkey) => ({
    pubkey,
    name: names[2] as string,
  })),
};
const statuses = ["online", "away", "offline", "unknown"] as const;
const none = () => () => {};
const session = {
  // Marks the whole session, as the main window has.
  unread: {},
  profiles: {
    snapshot: () => profiles,
    subscribe: none,
    ensure: async () => {},
  },
  agentChoices: { snapshot: () => ({ identities: [] }), subscribe: none },
  presence: {
    subscribe: none,
    status: (pubkey: string) =>
      statuses[members.indexOf(pubkey) % statuses.length] ?? "unknown",
  },
  media: (url: string) => url,
} as unknown as RelaySession;

declare global {
  interface Window {
    teamPeekOpened: string[];
  }
}
window.teamPeekOpened = [];

const root = document.getElementById("root");
if (root)
  createRoot(root).render(
    <main style={{ padding: 48 }}>
      <div className="text-message">
        <MessageMarkdown
          row={{
            id: "sent",
            authorId: key(40),
            createdAt: 0,
            channelId: "fixture",
            content: `Could ${members.map(written).join(" ")} take a look at the launch plan?`,
            mentions: members.slice(0, notified),
            mentionReferences: members.slice(notified),
            teamMentions: [{ name: "Spy Kids", members }],
            emoji: [],
            participants: [],
            attachments: [],
            reactions: [],
            replyCount: 0,
          }}
          session={session}
          directory={directory}
          participantProfiles={profiles}
          canOpenLink={() => true}
          onOpenLink={(target) => {
            window.teamPeekOpened.push(target);
            return true;
          }}
        />
      </div>
    </main>,
  );
