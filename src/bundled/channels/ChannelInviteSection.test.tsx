// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type {
  CommunityMembership,
  MembershipSnapshot,
} from "../moderation/membership";
import { ChannelInviteSection } from "./ChannelInviteSection";

afterEach(cleanup);

function membership(role: "owner" | "admin" | "member") {
  const snapshot: MembershipSnapshot = {
    status: "ready",
    members: [],
    role,
    refreshing: false,
  };
  return {
    snapshot: () => snapshot,
    subscribe: () => () => {},
    ensure: () => () => {},
  } as unknown as CommunityMembership;
}

it("sends a community admin to the community's invite links", async () => {
  const onInvite = vi.fn();
  render(
    <ChannelInviteSection
      membership={membership("admin")}
      onInvite={onInvite}
    />,
  );
  await userEvent.click(
    screen.getByRole("button", { name: "Invite people to the community" }),
  );
  expect(onInvite).toHaveBeenCalledOnce();
});

it("shows nothing to a community member who can't invite", () => {
  const { container } = render(
    <ChannelInviteSection
      membership={membership("member")}
      onInvite={() => {}}
    />,
  );
  expect(container).toBeEmptyDOMElement();
});
