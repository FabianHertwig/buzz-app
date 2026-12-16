// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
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
import { StrictMode, type ReactElement, type ReactNode } from "react";
import { createRelaySession } from "../relay/session";
import type { LiveCallbacks } from "../relay/live";
import type { RelayEvent } from "../relay/events";
import {
  keypair,
  message,
  roster,
  completeHeads,
  flush,
  scriptedTransport,
  signed,
} from "../relay/testing";
import type { ConversationExtensions } from "../conversation/contracts";
import { VoiceNoteCard } from "../../bundled/voice-notes/VoiceNoteCard";
import { ChannelTimeline } from "./ChannelTimeline";

// Virtualizer boundary: render only "visible" indices plus `keepMounted`,
// as Virtua does for rows scrolled out of its buffer. Layout is browser-tested.
const view = vi.hoisted(() => ({
  visible: undefined as ReadonlySet<number> | undefined,
}));
vi.mock("virtua", async () => {
  const { Children, forwardRef, useImperativeHandle } = await import("react");
  return {
    Virtualizer: forwardRef(function Virtualizer(
      {
        children,
        data = [],
        keepMounted = [],
      }: {
        children: ReactNode | ((row: unknown, index: number) => ReactNode);
        data?: readonly unknown[];
        keepMounted?: readonly number[];
      },
      ref,
    ) {
      useImperativeHandle(ref, () => ({
        cache: undefined,
        findItemIndex: () => 0,
        getItemOffset: () => 0,
        scrollOffset: 0,
        scrollSize: 0,
        viewportSize: 0,
        scrollTo() {},
        scrollToIndex() {},
      }));
      return (
        <ol>
          {Children.toArray(
            typeof children === "function" ? data.map(children) : children,
          ).map((child, index) =>
            !view.visible ||
            view.visible.has(index) ||
            keepMounted.includes(index) ? (
              <li key={(child as ReactElement).key}>{child}</li>
            ) : null,
          )}
        </ol>
      );
    }),
  };
});

const viewer = keypair(),
  other = keypair(),
  relay = keypair();
const target = message(other, "c", "Look", 1, [
  ["imeta", "url https://relay.test/media/a.png", "m image/png"],
]);
const neighbor = message(other, "c", "Neighbor", 2);
const owners: { dispose(): void }[] = [];
beforeEach(() => {
  view.visible = undefined;
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  for (const owner of owners.splice(0)) owner.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

async function mount(
  targetEvent = target,
  initial = [targetEvent, neighbor],
  options: {
    media?: (url: string) => string;
    extensions?: ConversationExtensions;
  } = {},
) {
  let live: LiveCallbacks | undefined;
  const scope = "https://relay.example";
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey, { scope });
  const owner = createRelaySession(
    {
      ...wire.transport,
      ...(options.media ? { media: options.media } : {}),
      writer: {
        sign: async (template) => signed(viewer, template),
        publish: async () => {},
      },
      subscribe(callbacks) {
        live = callbacks;
        return { update() {}, retry() {}, dispose() {} };
      },
    },
    { outboxStorage: { load: () => [], save() {} } },
  );
  owners.push(owner);
  owner.session.channels.ensure("c");
  live?.receive([roster(relay, "c", [viewer.pubkey], 1), ...initial]);
  completeHeads(wire, relay, initial);
  await flush();
  const tree = () => (
    <StrictMode>
      <ChannelTimeline
        channelId="c"
        scope="viewer"
        queries={owner.session}
        window={owner.session.channels.window("c")}
        onOpenLink={() => false}
        extensions={options.extensions}
      />
    </StrictMode>
  );
  const result = render(tree());
  const row = () =>
    document.querySelector<HTMLElement>(
      `[data-message-id="${targetEvent.id}"]`,
    );
  const neighborRow = () =>
    document.querySelector(`[data-message-id="${neighbor.id}"]`);
  return {
    receive(event: RelayEvent) {
      act(() => {
        live?.receive([event]);
        result.rerender(tree());
      });
    },
    row,
    neighborRow,
    // Scroll the target out of the virtualizer buffer.
    evict() {
      const index = owner.session.channels
        .window("c")
        .rows.findIndex((row) => row.id === neighbor.id);
      view.visible = new Set([index]);
      result.rerender(tree());
    },
  };
}

it("keeps an image row mounted while its fullscreen viewer is open, then releases it after restoring focus", async () => {
  const user = userEvent.setup();
  const h = await mount();
  const row = h.row();
  if (!row) throw new Error("Missing target row");
  const thumbnail = within(row).getByRole("link", {
    name: "Open image attachment",
  });
  await user.click(thumbnail);
  const dialog = await screen.findByRole("dialog", {
    name: "Image attachment",
  });
  // Focus inside the portal leaves the timeline's focused row unset.
  h.evict();
  expect(h.row()).toBe(row);
  expect(dialog.isConnected).toBe(true);
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(thumbnail));
  h.evict();
  expect(h.row()).toBe(row);
  // Restored focus keeps the row; once focus leaves, the pin must be gone.
  act(() => thumbnail.blur());
  h.evict();
  await waitFor(() => expect(h.row()).toBeNull());
});

// Playing media and the image viewer hold the same row; releasing either
// must leave the other's pin in place.
it("keeps a row pinned while either playing media or its image viewer remains active", async () => {
  const user = userEvent.setup();
  const mixed = message(other, "c", "Watch and look", 1, [
    ["imeta", "url https://relay.test/media/a.png", "m image/png"],
    ["imeta", "url https://relay.test/media/a.mp3", "m audio/mpeg"],
  ]);
  const h = await mount(mixed, [mixed, neighbor], {
    media: proxied,
  });
  const row = h.row();
  const audio = row?.querySelector("audio");
  if (!row || !audio) throw new Error("Missing mixed media row");
  let paused = false;
  Object.defineProperty(audio, "paused", { get: () => paused });
  fireEvent.play(audio);
  await act(async () => {});
  const thumbnail = within(row).getByRole("link", {
    name: "Open image attachment",
  });
  await user.click(thumbnail);
  await screen.findByRole("dialog", { name: "Image attachment" });
  // Closing the viewer while audio plays must leave the playback pin intact.
  await user.keyboard("{Escape}");
  await waitFor(() => expect(document.activeElement).toBe(thumbnail));
  await act(() => new Promise<void>((r) => requestAnimationFrame(() => r())));
  act(() => thumbnail.blur());
  h.evict();
  expect(h.row()).toBe(row);
  // Reopening the viewer and pausing audio must leave the viewer's pin intact.
  await user.click(thumbnail);
  const dialog = await screen.findByRole("dialog", {
    name: "Image attachment",
  });
  paused = true;
  fireEvent.pause(audio);
  await act(() => new Promise((resolve) => setTimeout(resolve)));
  h.evict();
  expect(h.row()).toBe(row);
  expect(dialog.isConnected).toBe(true);
  await user.keyboard("{Escape}");
  await waitFor(() => expect(document.activeElement).toBe(thumbnail));
  act(() => thumbnail.blur());
  h.evict();
  await waitFor(() => expect(h.row()).toBeNull());
});

// Inline audio plays only from the relay proxy; other sources are file cards.
const proxied = (url: string) =>
  `/api/relay/primary/media?url=${encodeURIComponent(url)}`;
// Readers must return stable snapshots, or useSyncExternalStore loops.
const empty: never[] = [];
const none = { snapshot: () => empty, subscribe: () => () => {} };
const voiceNote = [
  {
    key: "voice-notes:player",
    pluginId: "voice-notes",
    revision: "1",
    id: "player",
    title: "Voice note",
    matches: (attachment: { name?: string }) =>
      !!attachment.name?.endsWith(".m4a"),
    component: ({ source }: { source: string }) => (
      <VoiceNoteCard source={source} duration={120} />
    ),
  },
];
const voiceNotes: ConversationExtensions = {
  tools: none,
  inline: none,
  attachments: { snapshot: () => voiceNote, subscribe: () => () => {} },
};

it.each([
  ["a plain audio attachment", "a.mp3", "audio/mpeg", "Play a.mp3", "pause"],
  ["a voice note", "voice.m4a", "audio/mp4", "Play voice note", "pause"],
  [
    "a voice note (reloaded)",
    "voice.m4a",
    "audio/mp4",
    "Play voice note",
    "emptied",
  ],
  ["an inline video", "a.mp4", "video/mp4", "Open video fullscreen", "ended"],
] as const)(
  "keeps a row mounted while %s plays, then lets it go when playback stops",
  async (_, file, mime, control, stop) => {
    const playing = message(other, "c", "Listen", 1, [
      ["imeta", `url https://relay.test/media/${file}`, `m ${mime}`],
    ]);
    const h = await mount(playing, [playing, neighbor], {
      media: proxied,
      extensions: voiceNotes,
    });
    const row = h.row();
    const player = row?.querySelector<HTMLMediaElement>("audio, video");
    if (!row || !player) throw new Error("Missing media row");
    within(row).getByRole("button", { name: control });
    // jsdom has no playback; report what a browser reports while playing.
    let paused = false;
    Object.defineProperty(player, "paused", { get: () => paused });
    fireEvent.play(player);
    // A browser delivers the play's mutation records before playback stops.
    await act(async () => {});
    h.evict();
    expect(h.row()).toBe(row);
    expect(player.isConnected).toBe(true);
    paused = true;
    fireEvent[stop](player);
    await waitFor(() => expect(h.row()).toBeNull());
    expect(h.neighborRow()).not.toBeNull();
  },
);

it("keeps a row mounted while another of its players still plays", async () => {
  const both = message(other, "c", "Listen", 1, [
    ["imeta", "url https://relay.test/media/a.mp3", "m audio/mpeg"],
    ["imeta", "url https://relay.test/media/a.mp4", "m video/mp4"],
  ]);
  const h = await mount(both, [both, neighbor], {
    media: proxied,
  });
  const row = h.row();
  const audio = row?.querySelector("audio");
  const video = row?.querySelector("video");
  if (!row || !audio || !video) throw new Error("Missing media row");
  const playing = new Set<HTMLMediaElement>([audio, video]);
  for (const player of playing)
    Object.defineProperty(player, "paused", {
      get: () => !playing.has(player),
    });
  fireEvent.play(audio);
  fireEvent.play(video);
  playing.delete(audio);
  fireEvent.pause(audio);
  // A released pin lets go a task later; wait it out before evicting.
  await act(() => new Promise((resolve) => setTimeout(resolve)));
  h.evict();
  expect(h.row()).toBe(row);
  playing.delete(video);
  fireEvent.pause(video);
  await waitFor(() => expect(h.row()).toBeNull());
});

it("lets a playing row go when its voice note fails", async () => {
  const failing = message(other, "c", "Listen", 1, [
    ["imeta", "url https://relay.test/media/voice.m4a", "m audio/mp4"],
  ]);
  const h = await mount(failing, [failing, neighbor], {
    media: proxied,
    extensions: voiceNotes,
  });
  const row = h.row();
  const audio = row?.querySelector("audio");
  if (!row || !audio) throw new Error("Missing media row");
  // A failed element can still report paused false.
  Object.defineProperty(audio, "paused", { get: () => false });
  fireEvent.play(audio);
  // A decode error is not retried.
  Object.defineProperty(audio, "error", { get: () => ({ code: 3 }) });
  fireEvent.error(audio);
  within(row).getByText("Audio unavailable. Retry playback.");
  // The card keeps its failed player, so no removal releases the row.
  expect(audio.isConnected).toBe(true);
  h.evict();
  await waitFor(() => expect(h.row()).toBeNull());
  expect(h.neighborRow()).not.toBeNull();
});

const claimer = [
  {
    key: "cards:claimer",
    pluginId: "cards",
    revision: "1",
    id: "claimer",
    title: "Claimed card",
    matches: (message: { content: string }) => message.content === "Claimed",
    ownsAttachment: () => true,
    component: () => <p>Claimed card</p>,
  },
];
const cards: ConversationExtensions = {
  tools: none,
  inline: none,
  messages: { snapshot: () => claimer, subscribe: () => () => {} },
};

// An edit listing no attachments keeps the original's, so only a claim can
// unmount the whole list.
it.each([
  ["is edited out", "Listen", "url https://relay.test/media/b.pdf"],
  [
    "is claimed, emptying the list",
    "Claimed",
    "url https://relay.test/media/a.mp3",
  ],
] as const)(
  "lets a playing row go when its player %s",
  async (_, content, url) => {
    const playing = message(other, "c", "Listen", 1, [
      ["imeta", "url https://relay.test/media/a.mp3", "m audio/mpeg"],
    ]);
    const h = await mount(playing, [playing, neighbor], {
      media: proxied,
      extensions: cards,
    });
    const row = h.row();
    const audio = row?.querySelector("audio");
    if (!row || !audio) throw new Error("Missing media row");
    Object.defineProperty(audio, "paused", { get: () => false });
    fireEvent.play(audio);
    h.evict();
    expect(h.row()).toBe(row);
    // React no longer dispatches events for the removed player.
    h.receive(
      signed(other, {
        kind: 40003,
        content,
        created_at: 3,
        tags: [
          ["h", "c"],
          ["e", playing.id],
          ["imeta", url],
        ],
      }),
    );
    expect(audio.isConnected).toBe(false);
    await waitFor(() => expect(h.row()).toBeNull());
    expect(h.neighborRow()).not.toBeNull();
  },
);

it("lets a playing agents row go when it collapses", async () => {
  const root = message(viewer, "c", "Request", 1);
  const step = message(other, "c", "Listen", 3, [
    ["audience", "agents"],
    ["imeta", "url https://relay.test/media/a.mp3", "m audio/mpeg"],
  ]);
  const h = await mount(step, [root, neighbor, step], {
    media: proxied,
  });
  fireEvent.click(
    await screen.findByRole("button", { name: /Show activity history/ }),
  );
  // The group's toggle takes focus, and a focused group stays mounted.
  act(() => (document.activeElement as HTMLElement).blur());
  const row = h.row();
  if (!row) throw new Error("Missing agents row");
  const line = within(row).getByRole("button", { name: /Listen/ });
  fireEvent.click(line);
  const audio = await waitFor(() => {
    const player = row.querySelector("audio");
    if (!player) throw new Error("Missing player");
    return player;
  });
  let paused = false;
  Object.defineProperty(audio, "paused", { get: () => paused });
  fireEvent.play(audio);
  fireEvent.click(line);
  await waitFor(() => expect(audio.isConnected).toBe(false));
  // A browser pauses the detached player, but React drops its pause.
  paused = true;
  fireEvent.pause(audio);
  h.evict();
  await waitFor(() => expect(h.row()).toBeNull());
  expect(h.neighborRow()).not.toBeNull();
});
