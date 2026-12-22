// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { stubAvatarBrowserApis } from "../agents/avatar-testing";
stubAvatarBrowserApis();
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { createRelaySession } from "../relay/session";
import { keypair, profile, scriptedTransport } from "../relay/testing";
import { ProfileCard } from "./ProfileCard";

afterEach(cleanup);

it("shows the local time of someone whose profile nothing has loaded yet", async () => {
  const viewer = keypair();
  const person = keypair();
  const owner = createRelaySession({
    ...scriptedTransport(viewer.pubkey, keypair().pubkey).transport,
    query: async (filters) =>
      filters.some(
        ({ kinds, authors }) =>
          kinds?.includes(0) && authors?.includes(person.pubkey),
      )
        ? [profile(person, { display_name: "Ada", tz: "Asia/Tokyo" })]
        : [],
  });
  try {
    render(
      <ProfileCard
        pubkey={person.pubkey}
        name="Ada"
        picture={undefined}
        agent={false}
        session={owner.session}
      />,
    );
    expect(screen.getByText("Ada")).toBeInTheDocument();
    expect(await screen.findByText(/\d{1,2}:\d{2}/)).toBeInTheDocument();
  } finally {
    cleanup();
    owner.dispose();
  }
});
