// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { useEffect, useRef, useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
  type ChannelLifecycleCapability,
  ChannelLifecycleUnconfirmed,
} from "../relay/channel-lifecycle";
import { createJoinRequests } from "../relay/channel-join";
import { ChannelJoinNotice } from "./ChannelJoinNotice";

afterEach(cleanup);

it.each([
  { guest: false, place: "channel" as const },
  { guest: true, place: "channel" as const },
  { guest: false, place: "chat" as const },
  { guest: true, place: "chat" as const },
])(
  "offers a $place preview Join only before Guest membership ($guest)",
  ({ guest, place }) => {
    const run = vi.fn();
    const started = vi.fn();
    render(
      <ChannelJoinNotice
        channelId="open"
        lifecycle={lifecycle(run)}
        joinable
        guest={guest}
        place={place}
        joinRole="guest"
        onJoin={started}
      />,
    );
    expect(
      screen.getByRole("region", { name: `Read-only ${place}` }),
    ).toHaveTextContent(
      `This ${place} is read-only${guest ? "" : ". Join to keep it in your sidebar and appear as a viewer."}`,
    );
    expect(!!screen.queryByRole("button", { name: "Join" })).toBe(!guest);
    expect(run).not.toHaveBeenCalled();
    expect(started).not.toHaveBeenCalled();
  },
);

/** The capability's join state is the lifecycle's own `createJoinRequests`,
 * run over the `run` each test controls. */
function lifecycle(
  run: ChannelLifecycleCapability["run"],
  available = true,
  listed: (channelId: string) => boolean = () => false,
): ChannelLifecycleCapability & { discovered(): void } {
  const listeners = new Set<() => void>();
  const joins = createJoinRequests({
    run: (channelId, signal) => run("join", channelId, signal),
    unconfirmed: (reason) => reason instanceof ChannelLifecycleUnconfirmed,
    listed,
    notify: () => {
      for (const listener of listeners) listener();
    },
  });
  return {
    available,
    run,
    joinState: joins.state,
    join: joins.join,
    watchJoin: joins.watch,
    discovered: joins.discovered,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as ChannelLifecycleCapability & { discovered(): void };
}

it.each([
  { guest: false, place: "channel" as const },
  { guest: true, place: "channel" as const },
  { guest: false, place: "chat" as const },
  { guest: true, place: "chat" as const },
])(
  "prioritizes archived $place state over guest access $guest and Join",
  ({ guest, place }) => {
    render(
      <ChannelJoinNotice
        channelId="archived"
        lifecycle={lifecycle(vi.fn())}
        joinable
        archived
        place={place}
        guest={guest}
        joinRole={guest ? "guest" : "member"}
        onJoin={vi.fn()}
      />,
    );
    expect(
      screen.getByRole("region", { name: `Archived ${place}` }),
    ).toHaveTextContent(new RegExp(`^This ${place} is archived$`));
    expect(screen.queryByRole("button", { name: "Join" })).toBeNull();
  },
);

it("offers Join only for a joinable channel on a connection that can send it", () => {
  const run = vi.fn();
  const { rerender } = render(
    <ChannelJoinNotice
      channelId="open"
      lifecycle={lifecycle(run, false)}
      joinable
      onJoin={() => {}}
    />,
  );
  expect(
    screen.getByText("You’re previewing this channel", { exact: true }),
  ).toBeVisible();
  expect(screen.queryByRole("button", { name: "Join" })).toBeNull();
  rerender(
    <ChannelJoinNotice
      channelId="open"
      lifecycle={lifecycle(run)}
      joinable={false}
      onJoin={() => {}}
    />,
  );
  expect(screen.queryByRole("button", { name: "Join" })).toBeNull();
  expect(run).not.toHaveBeenCalled();
});

it.each(["member", "guest"] as const)(
  "joins once with %s admission and keeps a failed join retryable",
  async (joinRole) => {
    let settle: { resolve(): void; reject(error: unknown): void } | undefined;
    const run = vi.fn(
      () =>
        new Promise<void>((resolve, reject) => {
          settle = { resolve, reject };
        }),
    );
    const started = vi.fn();
    render(
      <ChannelJoinNotice
        channelId="open"
        lifecycle={lifecycle(run)}
        joinable
        joinRole={joinRole}
        onJoin={started}
      />,
    );
    const button = screen.getByRole("button", { name: "Join" });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(run).toHaveBeenCalledOnce();
    // The page owns focus handoff; membership may arrive before the run settles.
    expect(started).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledWith("join", "open", expect.any(AbortSignal));
    expect(button).toHaveAttribute("aria-disabled", "true");
    await act(async () =>
      settle?.reject(new ChannelLifecycleUnconfirmed(new Error("timeout"))),
    );
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Join may have taken effect, but it is not confirmed yet. Try again to check.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Join" }));
    expect(run).toHaveBeenCalledTimes(2);
    expect(started).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
    await act(async () => settle?.resolve());
    expect(screen.getByRole("button", { name: "Join" })).not.toHaveAttribute(
      "aria-disabled",
      "true",
    );
  },
);

it("waits for content once per channel and stays visible during refresh", () => {
  const props = {
    lifecycle: lifecycle(vi.fn()),
    joinable: true,
    onJoin: vi.fn(),
  };
  const { rerender } = render(
    <ChannelJoinNotice {...props} channelId="open" ready={false} />,
  );
  expect(screen.queryByRole("button", { name: "Join" })).toBeNull();
  rerender(<ChannelJoinNotice {...props} channelId="open" ready />);
  expect(screen.getByRole("button", { name: "Join" })).toBeInTheDocument();
  rerender(<ChannelJoinNotice {...props} channelId="open" ready={false} />);
  expect(screen.getByRole("button", { name: "Join" })).toBeInTheDocument();
  rerender(<ChannelJoinNotice {...props} channelId="other" ready={false} />);
  expect(screen.queryByRole("button", { name: "Join" })).toBeNull();
});

it.each(["member", "guest"] as const)(
  "shows a %s join the relay stored for the channel's membership authority as requested, keeping focus",
  async (joinRole) => {
    const run = vi.fn(async () => "requested" as const);
    render(
      <ChannelJoinNotice
        channelId="open"
        lifecycle={lifecycle(run)}
        joinable
        joinRole={joinRole}
        onJoin={() => {}}
      />,
    );
    // The live region is in the page, empty, before the request lands.
    const region = screen.getByRole("status");
    expect(region).toBeEmptyDOMElement();
    const join = screen.getByRole("button", { name: "Join" });
    join.focus();
    await act(async () => {
      fireEvent.click(join);
    });
    expect(screen.getByRole("status")).toBe(region);
    const receipt = within(region).getByText("Join requested");
    expect(receipt).toBeVisible();
    expect(screen.queryByRole("button", { name: "Join" })).toBeNull();
    // Focus goes to the text, not to the live region that announces it.
    expect(receipt).toHaveFocus();
    expect(region).not.toHaveFocus();
    expect(run).toHaveBeenCalledOnce();
  },
);

it("leaves focus where a person moved while the join was pending", async () => {
  const other = document.createElement("button");
  document.body.append(other);
  render(
    <ChannelJoinNotice
      channelId="open"
      lifecycle={lifecycle(async () => "requested" as const)}
      joinable
      onJoin={() => {}}
    />,
  );
  const join = screen.getByRole("button", { name: "Join" });
  join.focus();
  fireEvent.click(join);
  other.focus();
  await act(async () => {});
  expect(screen.getByRole("status")).toHaveTextContent("Join requested");
  expect(other).toHaveFocus();
  other.remove();
});

it("shares a requested join between the views of one channel for as long as one is open", async () => {
  const run = vi.fn(async () => "requested" as const);
  const shared = lifecycle(run);
  const view = (place: "channel" | "chat", channelId = "open") => (
    <ChannelJoinNotice
      key={place}
      channelId={channelId}
      lifecycle={shared}
      joinable
      place={place}
      onJoin={() => {}}
    />
  );
  const { rerender } = render(
    <>
      {view("channel")}
      {view("chat")}
    </>,
  );
  const [first] = screen.getAllByRole("button", { name: "Join" });
  await act(async () => {
    fireEvent.click(first as HTMLElement);
  });
  // The other view offers no second request.
  expect(screen.queryByRole("button", { name: "Join" })).toBeNull();
  expect(screen.getAllByText("Join requested")).toHaveLength(2);
  // Closing one view leaves the other agreeing.
  rerender(view("channel"));
  expect(screen.getByText("Join requested")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Join" })).toBeNull();
  // Navigating away and back is a new visit: Join is offered again.
  rerender(<div />);
  rerender(view("channel"));
  expect(screen.getByRole("button", { name: "Join" })).toBeVisible();
  expect(run).toHaveBeenCalledOnce();
});

/** A view of the channel as its page keeps it: the intent to focus the
 * composer once membership arrives lasts from Join until the join ends. */
function View({
  name,
  shared,
  member = false,
}: {
  name: string;
  shared: ChannelLifecycleCapability;
  member?: boolean;
}) {
  const [joining, setJoining] = useState(false);
  const composer = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!joining || !member) return;
    setJoining(false);
    composer.current?.focus();
  }, [joining, member]);
  return (
    <section aria-label={name}>
      <ChannelJoinNotice
        channelId="open"
        lifecycle={shared}
        joinable
        place={name === "thread" ? "chat" : "channel"}
        onJoin={() => setJoining(true)}
        onJoinEnded={() => setJoining(false)}
      />
      <textarea aria-label={`${name} composer`} ref={composer} />
    </section>
  );
}

it("shows every open view only the receipt when a retry from another view is requested, and moves no focus on approval", async () => {
  const run = vi
    .fn<ChannelLifecycleCapability["run"]>()
    .mockRejectedValueOnce(new Error("Join refused"))
    .mockResolvedValue("requested");
  const shared = lifecycle(run);
  const { rerender } = render(
    <>
      <View name="channel" shared={shared} />
      <View name="thread" shared={shared} />
    </>,
  );
  const channel = within(screen.getByRole("region", { name: "channel" }));
  const thread = within(screen.getByRole("region", { name: "thread" }));
  await act(async () => {
    fireEvent.click(channel.getByRole("button", { name: "Join" }));
  });
  // The channel's failure is the channel's, shown by both views.
  expect(channel.getByRole("alert")).toHaveTextContent("Join refused");
  expect(thread.getByRole("alert")).toHaveTextContent("Join refused");
  await act(async () => {
    fireEvent.click(thread.getByRole("button", { name: "Join" }));
  });
  for (const view of [channel, thread]) {
    expect(view.getByText("Join requested")).toBeVisible();
    expect(view.queryByRole("alert")).toBeNull();
    expect(view.queryByRole("button", { name: "Join" })).toBeNull();
  }
  // Approval arrives later: neither view moves focus to its composer.
  rerender(
    <>
      <View name="channel" shared={shared} member />
      <View name="thread" shared={shared} member />
    </>,
  );
  expect(document.body).toHaveFocus();
  expect(run).toHaveBeenCalledTimes(2);
});

it("keeps a join alive for the view still open when the one that started it closes", async () => {
  let reply!: (outcome: "requested") => void;
  let signal: AbortSignal | undefined;
  const run = vi.fn<ChannelLifecycleCapability["run"]>(
    (_action, _channel, abort) => {
      signal = abort;
      return new Promise<"requested">((resolve) => {
        reply = resolve;
      });
    },
  );
  const shared = lifecycle(run);
  const view = (name: string) => (
    <View key={name} name={name} shared={shared} />
  );
  const { rerender } = render(
    <>
      {view("channel")}
      {view("thread")}
    </>,
  );
  fireEvent.click(
    within(screen.getByRole("region", { name: "thread" })).getByRole("button", {
      name: "Join",
    }),
  );
  // The thread closes after the join was sent, before the relay replied.
  rerender(view("channel"));
  expect(signal?.aborted).toBe(false);
  await act(async () => reply("requested"));
  expect(screen.getByText("Join requested")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Join" })).toBeNull();
  expect(run).toHaveBeenCalledOnce();
});

it("shows a guest the read-only message, not a stale request, when approval arrives before the join's receipt", async () => {
  let reply!: (outcome: "requested") => void;
  let listed = false;
  const shared = lifecycle(
    () =>
      new Promise<"requested">((resolve) => {
        reply = resolve;
      }),
    true,
    () => listed,
  );
  render(
    <ChannelJoinNotice
      channelId="open"
      lifecycle={shared}
      joinable
      joinRole="guest"
      onJoin={() => {}}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Join" }));
  // The relay lists the viewer while the join is still waiting for its reply.
  listed = true;
  act(() => shared.discovered());
  await act(async () => reply("requested"));
  expect(screen.queryByText("Join requested")).toBeNull();
  expect(
    screen.getByRole("region", { name: "Read-only channel" }),
  ).toHaveTextContent("This channel is read-only");
});
