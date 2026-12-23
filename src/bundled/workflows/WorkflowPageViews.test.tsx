// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Context } from "@deepseek-ai/cordis";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parse } from "yaml";
import type { RelaySession } from "../../features/relay/session";
import { createProfileDirectory } from "../../features/relay/profile-directory";
import {
  WorkflowPageViewsService,
  type WorkflowPageView,
  type WorkflowPageViewProps,
} from "../../features/workflows/page-views";
import type { WorkflowDefinition } from "../../features/workflows/types";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import {
  createWorkflowFixture,
  fixtureChannel,
  fixtureDefinition,
  fixtureViewer,
} from "./fixtures";
import { WorkflowCommunity } from "./WorkflowsPage";
import { apply } from "./index";

vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);
beforeEach(() => localStorage.clear());
afterEach(cleanup);

function host() {
  const root = new Context();
  root.provide("pluginStatus", {
    isActive: () => true,
    subscribe: () => () => {},
  });
  const registry = new WorkflowPageViewsService(root);
  const plugin = async (id: string, view: WorkflowPageView) => {
    const fiber = root
      .extend({ pluginOwner: { id, revision: "one" } })
      .plugin((ctx: Context) => {
        ctx.workflowPageViews?.register(view);
      });
    await fiber.await();
    return () => act(async () => void (await fiber.dispose()));
  };
  return { root, registry, plugin };
}

const another: WorkflowDefinition = {
  ...fixtureDefinition,
  id: "99999999-9999-4999-8999-999999999999",
  yaml: fixtureDefinition.yaml.replace("Message helper", "Second helper"),
};

function page(
  registry: WorkflowPageViewsService,
  items: readonly WorkflowDefinition[] = [fixtureDefinition],
) {
  const fixture = createWorkflowFixture();
  const show = (next: readonly WorkflowDefinition[]) =>
    fixture.definitions.update({
      status: "ready",
      data: { partial: false, items: next },
    });
  show(items);
  const roster = (channel: { name: string; archived?: boolean }) => ({
    status: "ready",
    channels: [{ id: fixtureChannel, ...channel }],
  });
  let list = roster({ name: "Fixture channel" });
  const listeners = new Set<() => void>();
  const updateChannel = (channel: { name: string; archived?: boolean }) => {
    list = roster(channel);
    for (const listener of listeners) listener();
  };
  const session = {
    scope: "example community",
    profiles: createProfileDirectory({ read: async () => [] }).queries,
    workflows: fixture.capability,
    channels: {
      list: () => list,
      ensureList: () => {},
      subscribeList: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  } as unknown as RelaySession;
  const rendered = render(
    <ToastProvider>
      <WorkflowCommunity
        session={session}
        viewer={fixtureViewer}
        pageViews={registry}
      />
    </ToastProvider>,
  );
  return { ...rendered, ...fixture, session, show, updateChannel };
}

const calendar: WorkflowPageView = {
  id: "month",
  title: "Calendar",
  pageBadge: () => <span>2 today</span>,
  component: ({ items, open, refreshRequest, Controls }) => (
    <>
      <p>Refreshed {refreshRequest} times</p>
      <button
        type="button"
        onClick={() => open({ id: "gone", owner: "", channelId: "" })}
      >
        Open a removed workflow
      </button>
      {items.map((item) => (
        <div key={item.key}>
          <button
            type="button"
            aria-pressed={item.selected}
            onClick={() => open(item.definition)}
          >
            {item.name} in {item.channel.name}
          </button>
          <p>{item.description}</p>
          {item.channel.archived && <p>Archived channel</p>}
          <p>
            {item.enabled === undefined
              ? "Unreadable"
              : item.enabled
                ? "On"
                : "Off"}
            {item.canEdit ? ", yours" : ", someone else's"}
            {item.pending && ", changing"}
          </p>
          <pre>{item.definition.yaml}</pre>
          <Controls item={item} />
        </div>
      ))}
    </>
  ),
};
let broken = false;
const costs: WorkflowPageView = {
  id: "report",
  title: "Costs",
  pageBadge: () => {
    throw new Error("No badge");
  },
  component: ({ items, Controls }) => {
    if (broken) throw new Error("No costs");
    return (
      <table>
        <tbody>
          {items.map((item) => (
            <Controls item={item} key={item.key}>
              {({ toggle, actions, status }) => (
                <tr>
                  <td>{toggle}</td>
                  <th scope="row">
                    {item.name} {status}
                  </th>
                  <td>{actions}</td>
                </tr>
              )}
            </Controls>
          ))}
        </tbody>
      </table>
    );
  },
};

const buzzList = () =>
  screen.queryByRole("button", { name: /^Open Message helper:/ });
// Anything else Buzz puts beside a view's own row is invalid in a table.
const expectOnlyRows = () =>
  expect(
    [...(document.querySelector("tbody")?.children ?? [])].map(
      (child) => child.tagName,
    ),
  ).toEqual(["TR"]);
const tab = (name: string) => screen.getByRole("tab", { name });
const region = (name: string) => within(screen.getByRole("region", { name }));

it("switches between Buzz's rows and plugin views, and keeps the page's filters and Refresh", async () => {
  const user = userEvent.setup();
  const { registry, plugin } = host();
  await plugin("example.costs", costs);
  await plugin("example.calendar", calendar);
  const other = { ...another, owner: "22".repeat(32) };
  page(registry, [fixtureDefinition, other]);
  expect(screen.getAllByRole("tab").map((item) => item.textContent)).toEqual([
    "Workflows",
    "Calendar",
    "Costs",
  ]);
  expect(buzzList()).toBeVisible();
  expect(screen.getByRole("button", { name: "Sort workflows" })).toBeVisible();

  await user.click(tab("Calendar"));
  expect(buzzList()).toBeNull();
  expect(screen.queryByRole("button", { name: "Sort workflows" })).toBeNull();
  expect(region("Calendar").queryByText(/^Second helper/)).toBeNull();
  await user.click(screen.getByRole("button", { name: "Refresh workflows" }));
  expect(region("Calendar").getByText("Refreshed 1 times")).toBeVisible();

  await user.click(screen.getByRole("button", { name: "Clear all" }));
  expect(region("Calendar").getByText(/^Second helper/)).toBeVisible();
  expect(region("Calendar").getByText("Off, yours")).toBeVisible();
  expect(region("Calendar").getByText("Off, someone else's")).toBeVisible();
  // The filters belong to the page, so they stay when the view changes.
  await user.click(tab("Costs"));
  expect(region("Costs").getByText(/^Second helper/)).toBeVisible();
});

it("shows Buzz's own message when no workflow matches", async () => {
  const { registry, plugin } = host();
  await plugin("example.calendar", calendar);
  page(registry, [{ ...another, owner: "22".repeat(32) }]);
  await userEvent.click(tab("Calendar"));
  expect(screen.getByText("You don’t have any workflows yet")).toBeVisible();
  expect(screen.queryByRole("region", { name: "Calendar" })).toBeNull();
});

it("shows Buzz's notice for a partial list, with or without the view", async () => {
  const { registry, plugin } = host();
  await plugin("example.calendar", calendar);
  const { definitions } = page(registry);
  await userEvent.click(tab("Calendar"));
  const partial = (items: readonly WorkflowDefinition[]) =>
    act(() =>
      definitions.update({ status: "ready", data: { partial: true, items } }),
    );
  const notice = "#Fixture channel returned a partial workflow list.";
  partial([fixtureDefinition]);
  expect(screen.getByText(notice)).toBeVisible();
  expect(screen.getByRole("region", { name: "Calendar" })).toBeVisible();
  partial([]);
  expect(screen.getByText(notice)).toBeVisible();
  expect(screen.queryByRole("region", { name: "Calendar" })).toBeNull();
});

it("opens and closes Buzz's details from a view, and returns focus to what opened them", async () => {
  const user = userEvent.setup();
  const { registry, plugin } = host();
  await plugin("example.calendar", calendar);
  page(registry, [fixtureDefinition, another]);
  await user.click(tab("Calendar"));
  const row = (name: string) =>
    screen.getByRole("button", { name: `${name} in Fixture channel` });
  const details = () =>
    screen.queryByRole("region", { name: /helper details$/ });

  await user.click(screen.getByRole("button", { name: /removed workflow/ }));
  expect(details()).toBeNull();
  await user.click(row("Message helper"));
  expect(details()).toHaveAccessibleName("Message helper details");
  expect(
    within(details() as HTMLElement).getByRole("button", { name: "Run now" }),
  ).toBeEnabled();
  expect(row("Message helper")).toHaveAttribute("aria-pressed", "true");
  await user.click(row("Second helper"));
  expect(details()).toHaveAccessibleName("Second helper details");
  expect(row("Message helper")).toHaveAttribute("aria-pressed", "false");
  await user.click(row("Second helper"));
  expect(details()).toBeNull();

  await user.click(row("Second helper"));
  const close = screen.getByRole("button", { name: /^Close Second helper/ });
  await user.click(close);
  expect(details()).toBeNull();
  expect(row("Second helper")).toHaveFocus();
});

it("gives each row Buzz's controls, whether or not the view places the parts", async () => {
  const user = userEvent.setup();
  const { registry, plugin } = host();
  await plugin("example.calendar", calendar);
  await plugin("example.costs", costs);
  const { calls, finish } = page(registry);
  for (const name of ["Calendar", "Costs"]) {
    await user.click(tab(name));
    const before = { ...calls };
    await user.click(
      screen.getByRole("button", { name: "Run now: Message helper" }),
    );
    expect(calls.trigger).toBe(before.trigger + 1);
    act(() => finish("succeeded"));

    await user.click(
      screen.getByRole("button", { name: "Actions for Message helper" }),
    );
    await user.click(
      await screen.findByRole("menuitem", { name: "Edit workflow" }),
    );
    const editor = screen.getByRole("dialog", { name: "Message helper" });
    await user.click(within(editor).getByRole("button", { name: "Cancel" }));

    await user.click(
      screen.getByRole("button", { name: "Actions for Message helper" }),
    );
    await user.click(
      await screen.findByRole("menuitem", { name: "Delete workflow" }),
    );
    expect(calls.delete).toBe(before.delete);
    if (name === "Costs") expectOnlyRows();
    await user.click(screen.getByRole("button", { name: "Delete workflow" }));
    expect(calls.delete).toBe(before.delete + 1);
    expect(region(name).getByText("Deleting…")).toBeVisible();
    if (name === "Calendar") {
      await user.click(screen.getByText("Message helper in Fixture channel"));
      expect(screen.queryByRole("region", { name: /details$/ })).toBeNull();
    }
    const toggle = screen.getByRole("switch", {
      name: "Enabled: Message helper",
    });
    expect(toggle).toHaveAttribute("aria-disabled", "true");
    expect(toggle).toHaveAccessibleDescription(
      "Waiting for the submitted change to be resolved.",
    );
    if (name === "Costs") expectOnlyRows();
    act(() => finish("rejected"));
    expect(region(name).queryByText("Deleting…")).toBeNull();
  }
});

it("lists, opens, runs and turns off a workflow with parts Buzz doesn't know, keeping its text", async () => {
  const user = userEvent.setup();
  const { registry, plugin } = host();
  await plugin("example.calendar", calendar);
  const yaml = `# Only when the tide is right
name: Tide watcher
enabled: true
mood: calm
trigger:
  on: tide_turned
  harbor: north
steps:
  - id: horn
    action: sound_horn
    volume: 11
`;
  const { calls, input, finish } = page(registry, [
    { ...fixtureDefinition, yaml },
  ]);
  await user.click(tab("Calendar"));
  const view = region("Calendar");
  expect(
    view.getByText("When its trigger matches, run an action."),
  ).toBeVisible();
  expect(view.getByText(/tide_turned/).textContent).toBe(yaml);

  await user.click(view.getByText("Tide watcher in Fixture channel"));
  expect(
    screen.getByRole("region", { name: "Tide watcher details" }),
  ).toBeVisible();
  await user.click(view.getByRole("button", { name: "Run now: Tide watcher" }));
  expect(calls.trigger).toBe(1);
  act(() => finish("succeeded"));

  await user.click(view.getByRole("switch", { name: "Enabled: Tide watcher" }));
  expect(calls.save).toBe(1);
  expect(input()?.yaml).toContain("# Only when the tide is right");
  expect(parse(input()?.yaml ?? "")).toEqual({
    ...parse(yaml),
    enabled: false,
  });
  expect(view.getByText("On, yours, changing")).toBeVisible();
});

it("shows Buzz's words for a workflow it can't read", async () => {
  const { registry, plugin } = host();
  await plugin("example.costs", costs);
  await plugin("example.calendar", calendar);
  page(registry, [{ ...fixtureDefinition, yaml: "name: [" }]);
  await userEvent.click(tab("Calendar"));
  expect(region("Calendar").getByText("Unreadable, yours")).toBeVisible();
  expect(
    region("Calendar").getByText("Unreadable configuration"),
  ).toBeVisible();
  await userEvent.click(tab("Costs"));
  expect(region("Costs").queryByRole("switch")).toBeNull();
  expect(region("Costs").getByText("Unreadable configuration")).toBeVisible();
});

it("remembers the chosen view, and shows Buzz's rows while its plugin is off", async () => {
  const { registry, plugin } = host();
  const stop = await plugin("example.calendar", calendar);
  const first = page(registry);
  await userEvent.click(tab("Calendar"));
  first.unmount();

  page(registry);
  expect(screen.getByRole("region", { name: "Calendar" })).toBeVisible();
  await stop();
  expect(buzzList()).toBeVisible();
  // With no plugin views the page has no switcher.
  expect(screen.queryByRole("tab")).toBeNull();
  await act(async () => void (await plugin("example.calendar", calendar)));
  expect(screen.getByRole("region", { name: "Calendar" })).toBeVisible();
});

it("shows Buzz's rows when a view fails, and tries the view again when it is chosen", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  broken = true;
  try {
    const { registry, plugin } = host();
    await plugin("example.costs", costs);
    page(registry);
    await userEvent.click(tab("Costs"));
    expect(buzzList()).toBeVisible();
    expect(tab("Workflows")).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText(/Costs isn't available right now/)).toBeVisible();
    broken = false;
    await userEvent.click(tab("Costs"));
    expect(region("Costs").getByText("Message helper")).toBeVisible();
    expect(screen.queryByText(/isn't available right now/)).toBeNull();
  } finally {
    broken = false;
    logged.mockRestore();
  }
});

it("adds plugin views and their badges to the page Buzz registers", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const { root, registry, plugin } = host();
    await plugin("example.costs", costs);
    await plugin("example.calendar", calendar);
    const stop = await plugin("example.reviews", {
      id: "reviews",
      title: "Reviews",
      pageBadge: () => <span>3 new</span>,
      component: () => null,
    });
    const { session } = page(registry);
    cleanup();
    const pages = { register: vi.fn() };
    const connection = {
      status: "ready",
      scope: "example community",
      generation: 1,
      session,
      viewer: fixtureViewer,
    };
    apply({
      pages,
      relay: { snapshot: () => connection, subscribe: () => () => {} },
      reflect: root.reflect,
    } as unknown as Parameters<typeof apply>[0]);
    const { badge: Badge, component: Page } =
      pages.register.mock.lastCall?.[0] ?? {};

    // The one that throws draws nothing and leaves the others.
    const badges = render(
      <button type="button">
        <Badge />
      </button>,
    );
    expect(screen.getByRole("button")).toHaveAccessibleName("2 today 3 new");
    await stop();
    expect(screen.getByRole("button")).toHaveAccessibleName("2 today");
    badges.unmount();

    render(
      <ToastProvider>
        <Page />
      </ToastProvider>,
    );
    await userEvent.click(tab("Calendar"));
    expect(region("Calendar").getByText(/^Message helper in/)).toBeVisible();
  } finally {
    logged.mockRestore();
  }
});

it("deletes from the details opened in a view, once confirmed", async () => {
  const user = userEvent.setup();
  const { registry, plugin } = host();
  await plugin("example.calendar", calendar);
  const { calls } = page(registry);
  await user.click(tab("Calendar"));
  await user.click(screen.getByText("Message helper in Fixture channel"));
  await user.click(
    within(
      screen.getByRole("region", { name: "Message helper details" }),
    ).getByRole("button", { name: "Actions for Message helper" }),
  );
  await user.click(
    await screen.findByRole("menuitem", { name: "Delete workflow" }),
  );
  expect(calls.delete).toBe(0);
  await user.click(screen.getByRole("button", { name: "Delete workflow" }));
  expect(calls.delete).toBe(1);
});

it("keeps the same items for a view until one changes", async () => {
  const user = userEvent.setup();
  const { registry, plugin } = host();
  const seen: WorkflowPageViewProps[] = [];
  await plugin("example.calendar", {
    ...calendar,
    component: (props) => {
      seen.push(props);
      return props.items.map((item) => (
        <button
          type="button"
          key={item.key}
          onClick={() => props.open(item.definition)}
        >
          {item.name}
        </button>
      ));
    },
  });
  page(registry, [fixtureDefinition, another]);
  await user.click(tab("Calendar"));
  const first = seen.at(-1);
  await user.click(screen.getByRole("button", { name: "Refresh workflows" }));
  expect(seen.at(-1)?.refreshRequest).toBe(1);
  expect(seen.at(-1)?.items).toBe(first?.items);

  await user.click(screen.getByRole("button", { name: "Second helper" }));
  const item = (props: WorkflowPageViewProps | undefined, name: string) =>
    props?.items.find((entry) => entry.name === name);
  expect(item(seen.at(-1), "Second helper")?.selected).toBe(true);
  expect(item(seen.at(-1), "Message helper")).toBe(
    item(first, "Message helper"),
  );
});

it("updates a view when a workflow's text or its channel changes", async () => {
  const { registry, plugin } = host();
  await plugin("example.calendar", calendar);
  await plugin("example.costs", costs);
  const { show, updateChannel } = page(registry);
  await userEvent.click(tab("Calendar"));
  const view = region("Calendar");
  act(() => show([{ ...another, id: fixtureDefinition.id }]));
  expect(view.getByText("Second helper in Fixture channel")).toBeVisible();
  act(() => updateChannel({ name: "Renamed" }));
  expect(view.getByText("Second helper in Renamed")).toBeVisible();
  expect(view.queryByText("Archived channel")).toBeNull();
  act(() => updateChannel({ name: "Renamed", archived: true }));
  expect(view.getByText("Archived channel")).toBeVisible();

  await userEvent.click(tab("Costs"));
  expect(
    screen.getByRole("button", { name: "Run now: Second helper" }),
  ).toHaveAccessibleDescription(/archived/i);
  expectOnlyRows();
});
