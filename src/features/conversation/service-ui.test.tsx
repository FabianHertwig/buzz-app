// @vitest-environment jsdom
import { Context } from "@deepseek-ai/cordis";
import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement, StrictMode, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PluginRuntime } from "../../plugins/runtime";
import { ConversationService } from "./service";
import type { RelaySession } from "../relay/session";
import type { ChannelMessage } from "../relay/contracts";

import { stubAvatarBrowserApis } from "../agents/avatar-testing";

stubAvatarBrowserApis();

const dispose: (() => Promise<unknown>)[] = [];
const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
beforeEach(() => {
  HTMLElement.prototype.scrollIntoView = () => {};
});

afterEach(async () => {
  cleanup();
  for (const release of dispose.splice(0)) await release();
  if (originalScrollIntoView)
    HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
  else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
});

it("renders controlled native reply grouping through a retained reader's UI", async () => {
  const host = new Context();
  const runtime = new PluginRuntime(host, async () => ({ apply() {} }));
  const conversation = new ConversationService(host);
  dispose.push(async () => {
    await runtime.dispose();
    await host.fiber.dispose();
  });

  function RetainedReader({ replies }: { replies: readonly string[] }) {
    const [open, setOpen] = useState(false);
    const h = createElement;

    return h(
      "section",
      { "aria-label": "Retained messages" },
      h(conversation.ui.ReplyBranch, {
        message: h("div", { "data-message-id": "root" }, "Root message"),
        layout: "thread",
        summary: h(conversation.ui.ReplySummary, {
          count: replies.length,
          participants: [],
          resolveName: (_id, fallback) => fallback,
          media: () => undefined,
        }),
        label: replies.length
          ? `View ${replies.length} ${replies.length === 1 ? "reply" : "replies"}`
          : "View thread",
        collapseLabel: "Collapse replies",
        hasReplies: replies.length > 0,
        open,
        depth: 0,
        onExpand: () => setOpen(true),
        onCollapse: () => setOpen(false),
        children: replies.map((id) =>
          h("div", { key: id, "data-message-id": id }, id),
        ),
      }),
    );
  }

  const user = userEvent.setup();
  const reader = (replies: readonly string[]) =>
    createElement(StrictMode, null, createElement(RetainedReader, { replies }));
  const view = render(reader([]));

  view.rerender(reader(["reply-one"]));
  const summary = screen.getByRole("button", { name: "View 1 reply" });
  expect(screen.getByText("1 reply")).toBeInTheDocument();

  await user.click(summary);
  expect(await screen.findByText("reply-one")).toHaveFocus();

  const collapse = screen.getByRole("button", { name: "Collapse replies" });
  await user.click(collapse);
  const collapsedSummary = screen.getByRole("button", {
    name: "View 1 reply",
  });
  await waitFor(() => expect(collapsedSummary).toHaveFocus());

  await user.click(collapsedSummary);
  expect(await screen.findByText("reply-one")).toHaveFocus();
  const collapseAgain = screen.getByRole("button", {
    name: "Collapse replies",
  });
  collapseAgain.focus();
  view.rerender(reader([]));

  await waitFor(() => expect(screen.getByText("Root message")).toHaveFocus());
  expect(
    screen.queryByRole("button", { name: /View .* replies?/ }),
  ).not.toBeInTheDocument();
});

it("gives plugins the host image viewer for an image outside any message", async () => {
  const host = new Context();
  const relayed = "https://relay.fixture.test/media/abc.png";
  // A session without transport reads no media, as before connecting.
  let media = (_url: string): string | undefined => undefined;
  const snapshot = {
    origin: "https://relay.fixture.test",
    session: { media: (url: string) => media(url) },
  };
  host.provide("relay", {
    snapshot: () => snapshot,
    subscribe: () => () => {},
  } as never);
  const runtime = new PluginRuntime(host, async () => ({ apply() {} }));
  const conversation = new ConversationService(host);
  dispose.push(async () => {
    await runtime.dispose();
    await host.fiber.dispose();
  });

  function Picture({ src }: { src: string }) {
    const [open, setOpen] = useState(true);
    return open
      ? createElement(conversation.ui.ImageViewer, {
          src,
          name: "Screenshot",
          onClose: () => setOpen(false),
        })
      : null;
  }

  // Third-party images load directly, whatever the session can read.
  const external = render(
    createElement(Picture, { src: "https://fixture.test/screenshot.png" }),
  );
  expect(
    screen.getByRole("dialog", { name: "Image viewer" }),
  ).toHaveTextContent("Screenshot");
  expect(screen.getByRole("img")).toHaveAttribute(
    "src",
    "https://fixture.test/screenshot.png",
  );
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  external.unmount();

  // Relay media gets the session's signed read, as message media does.
  media = (url) => `/api/relay/media?url=${encodeURIComponent(url)}`;
  render(createElement(Picture, { src: relayed }));
  expect(screen.getByRole("img")).toHaveAttribute(
    "src",
    `/api/relay/media?url=${encodeURIComponent(relayed)}`,
  );
});

const message = (id: string, content: string): ChannelMessage => ({
  id,
  channelId: "general",
  authorId: "author",
  createdAt: 1,
  content,
  mentions: [],
  attachments: [],
  reactions: [],
  replyCount: 0,
  participants: [],
});

it("draws a message body with plugin renderers and no row chrome", async () => {
  const host = new Context();
  const plugin = {
    manifest: { id: "test.cards", name: "Cards", apiVersion: 1 as const },
    enabled: true,
    source: "external" as const,
    revision: "one",
    previous: null,
    reloadable: true,
    error: null,
  };
  const runtime = new PluginRuntime(host, async () => ({
    apply(ctx: Context) {
      ctx.conversation.registerLink({
        id: "docs",
        title: "Docs",
        matches: (url) => url === "https://example.org/docs",
        component: () => <button type="button">Plugin docs</button>,
      });
      ctx.conversation.registerCodeBlock({
        id: "diagram",
        title: "Diagram",
        matches: (language) => language === "diagram",
        component: () => <button type="button">Plugin diagram</button>,
      });
      ctx.conversation.registerInline({
        id: "tada",
        title: "Tada",
        matches: ({ text }) => {
          const start = text.indexOf("tada");
          return start < 0 ? [] : [{ start, end: start + 4 }];
        },
        component: () => createElement("span", null, "🎉"),
      });
      ctx.conversation.registerMessage({
        id: "card",
        title: "Card",
        matches: (message) => message.content.startsWith("card:"),
        component: ({ message }) =>
          createElement("output", null, `Card ${message.content.slice(5)}`),
      });
      ctx.conversation.registerMessage({
        id: "broken",
        title: "Broken",
        matches: (message) => message.content.startsWith("broken:"),
        component: () => {
          throw new Error("broken card");
        },
      });
    },
  }));
  const conversation = new ConversationService(host);
  dispose.push(async () => {
    await runtime.dispose();
    await host.fiber.dispose();
  });
  runtime.reconcile([plugin]);
  await waitFor(() => expect(conversation.messages.snapshot()).toHaveLength(2));

  const opened: string[] = [];
  const body = (content: string) =>
    createElement(conversation.ui.MessageBody, {
      row: message(content, content),
      media: () => undefined,
      onOpenLink: (url) => {
        opened.push(url);
        return true;
      },
      lines: 2,
    });

  const user = userEvent.setup();
  const text = render(
    body(
      "tada **notes** at https://example.com/notes\n\n```sh\npnpm test\n```",
    ),
  );
  expect(screen.getByText("🎉")).toBeInTheDocument();
  expect(screen.getByText("notes").tagName).toBe("STRONG");
  expect(screen.getByText("pnpm test").closest("pre")).not.toBeNull();
  expect(screen.queryByRole("group", { name: "Message actions" })).toBeNull();
  await user.click(screen.getByRole("link", { name: /example\.com\/notes/ }));
  expect(opened).toEqual(["https://example.com/notes"]);
  text.unmount();

  // A plugin card replaces the Markdown, and a failing one falls back to it.
  render(body("card:launch"));
  expect(screen.getByText("Card launch")).toBeInTheDocument();
  render(body("broken:launch"));
  expect(await screen.findByText("broken:launch")).toBeInTheDocument();
  cleanup();

  const { MessageBubble, MessageBody } = conversation.ui;
  expect(MessageBody.supportsPreview).toBe(true);
  if (!MessageBubble) throw new Error("Missing preview surface");
  const media = vi.fn(() => "https://example.org/image.png");
  const view = render(
    <MessageBubble own>
      <MessageBody
        preview
        row={message(
          "preview",
          [
            "card: **tada** [docs](https://example.org/docs)",
            "||secret [hidden](https://example.org/secret)||",
            "![image](https://example.org/image.png)",
            "```diagram\na -> b\n```",
          ].join("\n\n"),
        )}
        media={media}
        onOpenLink={() => true}
      />
    </MessageBubble>,
  );
  expect(screen.getByText("tada").tagName).toBe("STRONG");
  expect(screen.getByText("a -> b").closest("pre")).not.toBeNull();
  expect(screen.getByRole("link")).toHaveAccessibleName("docs");
  expect(view.container).not.toHaveTextContent(/secret|hidden|🎉/);
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.queryByRole("img")).toBeNull();
  expect(media).not.toHaveBeenCalled();
});

function previewService() {
  const host = new Context();
  const open = vi.fn();
  host.provide("navigation", { open } as never);
  const runtime = new PluginRuntime(host, async () => ({ apply() {} }));
  const { MessageBody } = new ConversationService(host).ui;
  dispose.push(async () => {
    await runtime.dispose();
    await host.fiber.dispose();
  });
  const preview = (row: ChannelMessage) => (
    <MessageBody
      preview
      row={row}
      media={() => undefined}
      onOpenLink={() => false}
    />
  );
  return { MessageBody, open, preview };
}

it("shows only the brief and keeps a forwarded copy separate from the author's note", () => {
  const { preview } = previewService();
  const row = message("one", "Notice\n\n⏱ 1:23 — **Brief**\n\nPrivate details");
  const view = render(
    preview({
      ...row,
      audience: "details",
      relayedFrom: { agent: "agent", verified: true, notice: "Notice" },
    }),
  );
  expect(view.container).toHaveTextContent(/^Brief$/);
  view.rerender(
    preview({
      ...row,
      forward: {
        note: "Read [docs][ref]",
        snapshot: {
          ...message("copy", "Original copy\n\n[ref]: https://example.org"),
          authorName: "Morgan",
        },
      },
    }),
  );
  expect(screen.getByText("Original copy")).toBeVisible();
  expect(screen.getByText("Read [docs][ref]")).toBeVisible();
  expect(screen.queryByRole("link")).toBeNull();
  for (const sensitive of [
    { ...message("diff", "private patch"), diff: { truncated: false } },
    {
      ...message("raw", '{"text":"private payload"}'),
      agentEnvelope: true as const,
    },
    message("data", '[0.5, {"private":true}]'),
    { ...message("ordinary", "private notes"), audience: "agents" as const },
  ]) {
    view.rerender(preview(sensitive));
    expect(view.container).toHaveTextContent(/\S/);
    expect(view.container).not.toHaveTextContent(/private/i);
  }
});

it("uses a neutral preview for costly Markdown in a message, details or forwarded copy", () => {
  const { preview } = previewService();
  // Repeated GFM autolink candidates can take seconds to parse.
  const long = message("long", `x ${"www.a_".repeat(2_666)}`);
  for (const row of [
    long,
    {
      ...long,
      audience: "details" as const,
      content: `Brief\n\n${long.content}`,
    },
    {
      ...message("forward", "Forwarded"),
      forward: {
        note: "Read this",
        snapshot: { ...long, authorName: "Morgan" },
      },
    },
  ]) {
    const { container } = render(preview(row));
    expect(container).toHaveTextContent(/\S/);
    expect(container).not.toHaveTextContent(/www\.a|Brief|Read this/);
  }
});

it("opens only locally readable preview links through the caller or session navigation", async () => {
  const { MessageBody, open } = previewService();
  const viewer = "a".repeat(64);
  const list = {
    status: "ready",
    channels: [{ id: "general", name: "general", members: [viewer] }],
  };
  let revoked = false;
  const refer = vi.fn();
  const media = vi.fn(() => undefined);
  const session = {
    viewer,
    media,
    scope: `https://example.org:${viewer}`,
    channels: {
      list: () => list,
      subscribeList: () => () => {},
      describe: (id: string) => ({
        state: id === "general" ? "found" : "withheld",
      }),
      revoked: () => revoked,
      refer,
    },
  } as unknown as RelaySession;
  const user = userEvent.setup();
  const onOpenLink = vi.fn((url: string) => url.endsWith("/docs"));
  const view = render(
    <MessageBody
      preview
      session={session}
      participantProfiles={
        new Map([
          [
            viewer,
            {
              name: "Morgan",
              picture:
                "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==",
            },
          ],
        ])
      }
      scope={`https://other.example.org:${viewer}`}
      row={{
        ...message(
          "link",
          [
            "Please see [](https://example.org/public) before Friday.",
            "[1](buzz://channel/general)",
            "@Morgan in #general",
            "[web](https://example.org/docs)",
            "[private](https://example.org/open/channel/private)",
            "[unknown](buzz://unknown)",
            "[malformed](https://example.org/open/channel/)",
            "[unsafe](javascript:alert)",
          ].join(" "),
        ),
        // Folding a linked thumbnail leaves its link label empty.
        attachmentSeams: ["Please see [".length],
        attachments: [{ url: "https://example.org/i.png", kind: "image" }],
        mentions: [viewer],
      }}
      media={media}
      onOpenLink={onOpenLink}
      canOpenLink={() => false}
    />,
  );
  const channel = screen.getByRole("link", { name: "1" });
  const web = screen.getByRole("link", { name: "web" });
  expect(view.container).toHaveTextContent("Please see before Friday.");
  expect(screen.getByRole("link", { name: "#general" })).toHaveAttribute(
    "href",
    "buzz://channel/general",
  );
  expect(view.container).toHaveTextContent("Morgan");
  expect(view.container.querySelector("img")).toBeNull();
  expect(media).not.toHaveBeenCalled();
  await user.hover(channel);
  await user.tab();
  expect(channel).toHaveFocus();
  expect(screen.getAllByRole("link")).toHaveLength(3);
  expect(refer).not.toHaveBeenCalled();
  expect(onOpenLink).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
  await user.keyboard("{Enter}");
  expect(open).toHaveBeenCalledWith(
    expect.objectContaining({
      channelId: "general",
      scope: { communityOrigin: "https://example.org", viewer },
    }),
  );
  expect(fireEvent.click(web)).toBe(false);
  expect(onOpenLink).toHaveBeenLastCalledWith("https://example.org/docs");
  expect(fireEvent.click(web, { ctrlKey: true })).toBe(true);
  revoked = true;
  expect(fireEvent.click(channel)).toBe(false);
  expect(open).toHaveBeenCalledTimes(1);
  expect(onOpenLink).toHaveBeenCalledTimes(2);
});

function pluginVideo(scope: string) {
  const ctx = new Context();
  const runtime = new PluginRuntime(ctx, async () => ({ apply() {} }));
  new ConversationService(ctx);
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  dispose.push(async () => {
    play.mockRestore();
    await runtime.dispose();
    await ctx.fiber.dispose();
  });

  const row = {
    id: "clip",
    channelId: "channel",
    authorId: "author",
    content: "Clip",
    createdAt: 1,
    mentions: [],
    participants: [],
    reactions: [],
    replyCount: 0,
    attachments: [
      { kind: "video" as const, url: "https://relay.test/clip.mp4" },
    ],
  };
  const message = (mediaSeekTo: number, request?: number) => (
    <ctx.conversation.ui.Message
      row={row}
      scope={scope}
      profile={undefined}
      day={false}
      retry={undefined}
      media={(url) => `/api/relay/media?url=${encodeURIComponent(url)}`}
      onOpenLink={() => false}
      mediaSeekTo={mediaSeekTo}
      {...(request !== undefined && { mediaSeekRequest: request })}
    />
  );
  function position() {
    const video = document.querySelector("video");
    if (!video) throw new Error("Expected a shown video");
    fireEvent.loadedMetadata(video);
    return video.currentTime;
  }
  return { message, play, position };
}

it("seeks a plugin video with or without a request number", () => {
  const { message, play, position } = pluginVideo("plugin-seek");
  const view = render(message(5));
  expect(position()).toBe(5);
  expect(play).toHaveBeenCalledTimes(1);

  view.rerender(message(12, 1));
  expect(position()).toBe(12);
  expect(play).toHaveBeenCalledTimes(2);
  view.rerender(message(12, 2));
  expect(position()).toBe(12);
  expect(play).toHaveBeenCalledTimes(3);

  const toggle = screen.getByRole("button", {
    name: "Hide video",
  });
  fireEvent.click(toggle);
  fireEvent.click(toggle);
  expect(position()).toBe(0);
  expect(play).toHaveBeenCalledTimes(3);
});

it("keeps a plugin video hidden on remount until a new seek request", () => {
  const { message, play, position } = pluginVideo("plugin-hidden-seek");
  const view = render(message(12, 1));
  fireEvent.click(screen.getByRole("button", { name: "Hide video" }));
  view.rerender(null);
  view.rerender(message(12, 2));
  expect(screen.getByRole("button", { name: "Video" })).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  expect(view.container.querySelector("video")).toBeNull();
  expect(play).toHaveBeenCalledTimes(0);

  view.rerender(message(12, 3));
  expect(position()).toBe(12);
  expect(play).toHaveBeenCalledTimes(1);
});
