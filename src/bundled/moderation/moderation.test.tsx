// @vitest-environment jsdom
import { Context } from "@deepseek-ai/cordis";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ConversationService } from "../../features/conversation/service";
import type { CommunityReader } from "../../features/communities/service";
import { provideNavigation } from "../../features/navigation/service";
import type {
  ChannelMessage,
  ChannelSummary,
} from "../../features/relay/contracts";
import type { RelayData } from "../../features/relay/service";
import type { RelaySession } from "../../features/relay/session";
import { flush } from "../../features/relay/testing";
import type { RelayStaffBackend } from "../../features/relay-staff/contract";
import { SettingsCardsService } from "../../features/settings/service";
import { createAdminAccess } from "../admin-access";
import { apply, inject } from "./index";
import manifest from "./manifest.json";

const request = vi.hoisted(() => vi.fn());
vi.mock("../../features/communities/api", () => ({
  communityRequest: request,
}));

const relayKey = "f".repeat(64);
const viewer = "a".repeat(64);
const member = "b".repeat(64);
const admin = "c".repeat(64);
const moderator = "d".repeat(64);
const departed = "e".repeat(64);
const channel = "0b9c8f7e-1d2a-4b3c-9e8f-7a6b5c4d3e2f";
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  request.mockReset();
});

async function setup(
  role: "owner" | "admin" | "member",
  grants: readonly string[] = [],
  roster?: Promise<void>,
  {
    communityModeration = true,
    viewerRole = "member",
    archived = false,
  }: {
    communityModeration?: boolean;
    viewerRole?: ChannelSummary["viewerRole"];
    archived?: boolean;
  } = {},
) {
  const channelStore = (initialRole: ChannelSummary["viewerRole"]) => {
    let channelRole = initialRole;
    const listeners = new Set<() => void>();
    const channelSummary = () => ({ viewerRole: channelRole, archived });
    return {
      queries: {
        get: channelSummary,
        list: () => ({ channels: [channelSummary()] }),
        subscribeList(listener: () => void) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      updateRole(role: ChannelSummary["viewerRole"]) {
        channelRole = role;
        for (const listener of listeners) listener();
      },
    };
  };
  let channels = channelStore(viewerRole);
  let session = {
    relayAuthor: relayKey,
    communityModeration,
    channels: channels.queries,
    subscribeLive: () => () => {},
    read: async () => {
      await roster;
      return [
        {
          id: "e".repeat(64),
          kind: 13534,
          pubkey: relayKey,
          created_at: 1,
          content: "",
          sig: "",
          tags: [
            ["member", viewer, role],
            ["member", member, "member"],
            ["member", admin, "admin"],
            ["member", moderator, "member"],
            ["grant", moderator, "moderator"],
            ...grants.map((grant) => ["grant", viewer, grant]),
          ],
        },
      ];
    },
  } as unknown as RelaySession;
  let generation = 1;
  const relayListeners = new Set<() => void>();
  const data = {
    snapshot: () => ({
      status: "ready",
      generation,
      scope: `https://primary.example:${viewer}`,
      viewer,
      session,
    }),
    subscribe(listener: () => void) {
      relayListeners.add(listener);
      return () => relayListeners.delete(listener);
    },
  } as unknown as RelayData;
  const root = new Context();
  provideNavigation(root);
  root.provide("pluginStatus", {
    isActive: () => true,
    subscribe: () => () => {},
  });
  root.provide("relay", data);
  const access = createAdminAccess(
    data,
    {
      snapshot: () => ({
        status: "ready",
        selected: "https://primary.example",
        viewer,
      }),
      subscribe: () => () => {},
    } as unknown as CommunityReader,
    { available: false } as RelayStaffBackend,
  );
  root.provide("adminAccess", access);
  new SettingsCardsService(root);
  const conversation = new ConversationService(root);
  const fiber = root
    .extend({ pluginOwner: { id: manifest.id, revision: "one" } })
    .plugin({ name: manifest.id, inject, apply });
  await fiber.await();
  await flush();
  cleanups.push(async () => {
    await fiber.dispose();
    await root.fiber.dispose();
    access.dispose();
  });
  const row = (authorId: string) =>
    ({
      id: authorId.replace(/./g, "9"),
      channelId: channel,
      authorId,
      delivery: "seen",
    }) as unknown as ChannelMessage;
  const offered = (authorId: string) =>
    conversation.actions
      .snapshot()
      .filter((action) => action.matches(row(authorId), session))
      .map((action) => action.title);
  if (!roster)
    await waitFor(() =>
      expect(access.membership.snapshot().status).toBe("ready"),
    );
  return {
    conversation,
    session,
    row,
    offered,
    access,
    updateChannelRole(role: ChannelSummary["viewerRole"]) {
      channels.updateRole(role);
    },
    replaceSession() {
      const oldChannels = channels;
      channels = channelStore("member");
      session = {
        ...session,
        channels: channels.queries,
      } as unknown as RelaySession;
      generation++;
      for (const listener of relayListeners) listener();
      return oldChannels;
    },
  };
}

it("offers moderation on rows already shown once the roster loads", async () => {
  let load = () => {};
  const h = await setup(
    "member",
    ["moderator"],
    new Promise<void>((resolve) => {
      load = resolve;
    }),
  );
  expect(h.offered(member)).toEqual([]);
  const refiltered = vi.fn();
  const stops = h.conversation.actions
    .snapshot()
    .map((action) => action.subscribe?.(refiltered));
  try {
    load();
    await waitFor(() =>
      expect(h.offered(member)).toEqual(["Remove message", "Time out member"]),
    );
    expect(refiltered).toHaveBeenCalled();
  } finally {
    for (const stop of stops) stop?.();
  }
});

const description = (control: HTMLElement) =>
  (control.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .map((id) => document.getElementById(id)?.textContent ?? "")
    .join(" ")
    .trim();

it("offers removal and timeouts only over people of lower standing", async () => {
  const asMember = await setup("member");
  expect(asMember.offered(admin)).toEqual([]);
  expect(asMember.offered(member)).toEqual([]);

  const asMaintainer = await setup("member", ["maintainer"]);
  expect(asMaintainer.offered(member)).toEqual([]);

  const asModerator = await setup("member", ["moderator"]);
  expect(asModerator.offered(member)).toEqual([
    "Remove message",
    "Time out member",
  ]);
  expect(asModerator.offered(moderator)).toEqual([]);
  expect(asModerator.offered(admin)).toEqual([]);
  expect(asModerator.offered(departed)).toEqual(["Remove message"]);

  const asAdmin = await setup("admin");
  expect(asAdmin.offered(member)).toEqual([
    "Remove message",
    "Time out member",
  ]);
  expect(asAdmin.offered(moderator)).toEqual([
    "Remove message",
    "Time out member",
  ]);
  expect(asAdmin.offered(admin)).toEqual([]);
  expect(asAdmin.offered(viewer)).toEqual([]);
  expect(asAdmin.offered(departed)).toEqual([
    "Remove message",
    "Time out member",
  ]);
});

it("offers only legacy authority when the relay lacks community moderation", async () => {
  const ordinaryChannel = await setup("owner", [], undefined, {
    communityModeration: false,
  });
  expect(ordinaryChannel.offered(member)).toEqual(["Time out member"]);

  const channelAdmin = await setup("member", [], undefined, {
    communityModeration: false,
    viewerRole: "admin",
  });
  expect(channelAdmin.offered(member)).toEqual(["Remove message"]);

  const grantOnly = await setup("member", ["moderator"], undefined, {
    communityModeration: false,
  });
  expect(grantOnly.offered(member)).toEqual([]);
});

it("tracks channel-local removal and eligibility after relay session replacement", async () => {
  const channelAdmin = await setup("member", [], undefined, {
    viewerRole: "admin",
  });
  expect(channelAdmin.offered(member)).toEqual(["Remove message"]);
  expect(channelAdmin.access.status(manifest.id)).toBe("allowed");
  const statuses: string[] = [];
  const menus: string[][] = [];
  const unsubscribeAccess = channelAdmin.access.subscribe(() =>
    statuses.push(channelAdmin.access.status(manifest.id)),
  );
  const remove = channelAdmin.conversation.actions
    .snapshot()
    .find((action) => action.id === "moderation-remove");
  const unsubscribeMenu = remove?.subscribe?.(() =>
    menus.push(channelAdmin.offered(member)),
  );
  try {
    const oldChannels = channelAdmin.replaceSession();
    await waitFor(() => expect(statuses.at(-1)).toBe("denied"));
    expect(menus.at(-1)).toEqual([]);
    channelAdmin.updateChannelRole("admin");
    expect(statuses.at(-1)).toBe("allowed");
    expect(menus.at(-1)).toEqual(["Remove message"]);

    const notifications = menus.length;
    oldChannels.updateRole("member");
    expect(menus).toHaveLength(notifications);

    channelAdmin.updateChannelRole("member");
    expect(statuses.at(-1)).toBe("denied");
    expect(menus.at(-1)).toEqual([]);
  } finally {
    unsubscribeAccess();
    unsubscribeMenu?.();
  }
});

it("hides removal in archived channels for channel admins and community moderators", async () => {
  const channelAdmin = await setup("member", [], undefined, {
    viewerRole: "admin",
    archived: true,
  });
  expect(channelAdmin.offered(member)).toEqual([]);

  const moderator = await setup("member", ["moderator"], undefined, {
    archived: true,
  });
  expect(moderator.offered(member)).toEqual(["Time out member"]);
});

it("removes a message and times out its author through the community", async () => {
  const h = await setup("owner");
  request.mockResolvedValue({ accepted: true });
  const open = (title: string) => {
    const action = h.conversation.actions
      .snapshot()
      .find((item) => item.title === title);
    if (!action) throw new Error(`${title} is not registered`);
    const close = vi.fn();
    const Component = action.component;
    const view = render(
      <Component
        message={h.row(member)}
        session={h.session}
        close={close}
        canOpen={() => false}
        open={() => false}
      />,
    );
    return { close, view };
  };

  const removal = open("Remove message");
  expect(
    description(screen.getByRole("dialog", { name: "Remove message" })),
  ).toBe(
    "Only this copy is hidden for everyone in the community. The removal is recorded with your name.",
  );
  const publicReason = screen.getByRole("textbox", { name: /Public reason/ });
  expect(description(publicReason)).toBe(
    "Anyone who can read this channel can see this reason.",
  );
  fireEvent.change(publicReason, { target: { value: "spam" } });
  fireEvent.click(screen.getByRole("button", { name: "Remove" }));
  await waitFor(() => expect(removal.close).toHaveBeenCalled());
  expect(request).toHaveBeenLastCalledWith(
    "https://primary.example",
    "moderation",
    {
      action: "remove",
      channel,
      event: h.row(member).id,
      reason: "spam",
    },
  );
  removal.view.unmount();

  request.mockResolvedValueOnce({
    accepted: false,
    message: "restricted: moderator access required",
  });
  const timeout = open("Time out member");
  expect(description(screen.getByRole("textbox", { name: /Reason/ }))).toBe(
    "The timeout notice includes this reason.",
  );
  fireEvent.click(screen.getByRole("button", { name: "Time out" }));
  expect(
    await screen.findByText("You can no longer moderate this person."),
  ).toBeTruthy();
  expect(timeout.close).not.toHaveBeenCalled();
  const before = Math.floor(Date.now() / 1000);
  fireEvent.click(screen.getByRole("button", { name: "Time out" }));
  await waitFor(() => expect(timeout.close).toHaveBeenCalled());
  const [, , body] = request.mock.lastCall ?? [];
  expect(body).toMatchObject({ action: "timeout", pubkey: member });
  expect(body.until - before).toBeGreaterThanOrEqual(3600);
  expect(body.until - before).toBeLessThan(3610);
});
