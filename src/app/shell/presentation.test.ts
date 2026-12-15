import { describe, expect, test } from "vitest";
import type { RegisteredPage } from "../../features/pages/service";
import {
  BellIcon,
  BrowserIcon,
  ChatsCircleIcon,
  NoteIcon,
  RobotIcon,
} from "../../shared/design-system/icons/index";
import {
  navigationOwner,
  listsInSidebar,
  orderPages,
  pagePresentation,
  pinnedPages,
  resolvePluginPins,
  addPinsByLabel,
  sortPinsByLabel,
} from "./presentation";

function page(key: string, title: string, icon?: string): RegisteredPage {
  const separator = key.indexOf("/");
  const pluginId = key.slice(0, separator);
  const id = key.slice(separator + 1);
  return {
    key,
    pluginId,
    id,
    title,
    revision: "bundled",
    component: () => null,
    ...(icon === undefined ? {} : { icon }),
  };
}

const messages = page("buzz.channels/channels", "Channels");
const inbox = page("buzz.inbox/inbox", "Inbox");
const bestie = page("buzz.bestie/bestie", "Bestie");
const projects = page("fixture.projects/projects", "Projects");

test("bundled page order ignores activation order without mutating the registry", () => {
  const input = Object.freeze([projects, bestie, messages, inbox]);
  expect(orderPages(input)).toEqual([messages, inbox, bestie, projects]);
  expect(input).toEqual([projects, bestie, messages, inbox]);
  expect(orderPages([messages, projects])).toEqual([messages, projects]);
  expect(orderPages([projects])).toEqual([projects]);
  expect(orderPages([])).toEqual([]);
});

test("other pages sort by label then full key and cannot claim bundled slots", () => {
  const alpha = page("example.alpha/page", "Alpha");
  const alpha2 = page("example.other/page", "Alpha");
  const foreignInbox = page("example.mail/inbox", "Inbox");
  const sameId = page("example.custom/projects", "Projects");
  const zulu = page("example.zulu/page", "Zulu");
  const expected = [
    messages,
    inbox,
    bestie,
    alpha,
    alpha2,
    foreignInbox,
    sameId,
    projects,
    zulu,
  ];
  expect(orderPages([...expected].reverse())).toEqual(expected);
  expect(
    orderPages([
      sameId,
      projects,
      alpha2,
      bestie,
      zulu,
      foreignInbox,
      messages,
      inbox,
      alpha,
    ]),
  ).toEqual(expected);
});

test("bundled pages get their own icons", () => {
  expect(pagePresentation(inbox).icon).toBe(BellIcon);
  expect(pagePresentation(page("buzz.agents/agents", "Agents")).icon).toBe(
    RobotIcon,
  );
  expect(pagePresentation(page("example.mail/inbox", "Inbox")).icon).toBe(
    BrowserIcon,
  );
});

describe("page mark precedence", () => {
  const owl = "data:image/svg+xml,%3Csvg%20id%3D%22owl%22%3E%3C%2Fsvg%3E";

  test.each([
    [
      "an external page with an icon gets its image beside BrowserIcon",
      page("example.plugin/main", "Example", owl),
      { label: "Example", icon: BrowserIcon, image: owl },
    ],
    [
      "an external page without an icon gets no image key",
      page("example.plugin/main", "Example"),
      { label: "Example", icon: BrowserIcon },
    ],
    [
      "bundled Inbox keeps BellIcon and ignores a declared icon",
      page("buzz.inbox/inbox", "Inbox", owl),
      { label: "Inbox", icon: BellIcon },
    ],
    [
      "the external legacy Notes reader keeps NoteIcon and ignores a declared icon",
      {
        ...page("buzz.relay-notes/notes", "Shared notes", owl),
        revision: "external-reader-v1",
      },
      { label: "Shared notes", icon: NoteIcon },
    ],
    [
      "bundled channels stays Messages and ignores a declared icon",
      page("buzz.channels/channels", "Channels", owl),
      { label: "Messages", icon: ChatsCircleIcon },
    ],
    [
      "an external page with local id channels keeps its own title and image",
      page("example.chat/channels", "Chat", owl),
      { label: "Chat", icon: BrowserIcon, image: owl },
    ],
  ] as const)("%s", (_name, input, mark) => {
    const { tone: _tone, ...actual } = pagePresentation(input);
    expect(actual).toStrictEqual(mark);
  });
});

// There is no separate dock: every requested placement lists the app in the
// Messages sidebar, except bundled Messages, which is the sidebar itself.
test.each([
  ["bundled Messages", "toolbar", false, messages],
  ["bundled Activity", "dock", true, inbox],
  ["a plugin", "topbar", true, page("example.plugin/main", "Plugin")],
] as const)(
  "%s with %s placement lists in the sidebar: %s",
  (_name, placement, listed, input) => {
    expect(listsInSidebar({ ...input, primary: true, placement })).toBe(listed);
  },
);

describe("navigation owner", () => {
  const primary = (
    key: string,
    fields: Partial<RegisteredPage> = {},
  ): RegisteredPage => ({ ...page(key, key), primary: true, ...fields });
  const listed = [
    primary("example.sidebar/main"),
    primary("example.listed/main", { placement: "sidebar" }),
    primary("example.own-sidebar/main", { sidebar: () => null }),
  ];
  const entries = [
    primary(messages.key),
    ...listed,
    primary("example.header/main", { placement: "topbar" }),
    primary("example.tools/main", { placement: "toolbar" }),
    primary("example.linked/main", { primary: false, placement: "sidebar" }),
  ];
  test.each([
    // Every external page listed in the Messages sidebar keeps Messages
    // selected, including one that supplies its own sidebar.
    ["example.sidebar/main", messages.key],
    ["example.listed/main", messages.key],
    ["example.own-sidebar/main", messages.key],
    // Apps that asked for the retired dock are listed there too.
    ["example.header/main", messages.key],
    ["example.tools/main", messages.key],
    // Destinations without a navigation entry select nothing in the dock.
    ["example.linked/main", "example.linked/main"],
    ["settings", "settings"],
    ["missing/page", "missing/page"],
  ])("%s belongs to %s", (selected, owner) => {
    expect(navigationOwner(entries, selected)).toBe(owner);
  });
  // Without Messages there is no app to keep selected.
  test.each(listed.map(({ key }) => key))(
    "%s owns itself when Messages is absent",
    (selected) => {
      const pages = entries.filter((page) => page.key !== messages.key);
      expect(navigationOwner(pages, selected)).toBe(selected);
    },
  );
});

test("unlisted conversation pages keep Messages without adding a navigation row", () => {
  const taskPage = {
    ...page("example.task/main", "Task"),
    primary: false,
    conversationNavigation: true,
  };
  expect(listsInSidebar(taskPage)).toBe(false);
  expect(
    navigationOwner([{ ...messages, primary: true }, taskPage], taskPage.key),
  ).toBe(messages.key);
  expect(navigationOwner([taskPage], taskPage.key)).toBe(taskPage.key);
});

describe("plugin pins", () => {
  const reminders = page("buzz.reminders/reminders", "Reminders");
  const notes = page("fixture.notes/notes", "Notes");
  const pages = [projects, notes, reminders, inbox];
  const builtInOn = ["buzz.reminders", "buzz.inbox"];

  test("before any choice, built-in plugins are pinned in navigation order", () => {
    expect(resolvePluginPins(undefined, builtInOn, pages)).toEqual([
      "buzz.inbox",
      "buzz.reminders",
    ]);
  });

  test("a built-in plugin that's on is a default pin before its page arrives", () => {
    // Saving the defaults while it is still starting keeps it pinned.
    expect(
      resolvePluginPins(undefined, [...builtInOn, "buzz.agents"], pages),
    ).toEqual(["buzz.inbox", "buzz.reminders", "buzz.agents"]);
  });

  test("a saved choice wins, even an empty one", () => {
    expect(resolvePluginPins(["fixture.notes"], builtInOn, pages)).toEqual([
      "fixture.notes",
    ]);
    expect(resolvePluginPins([], builtInOn, pages)).toEqual([]);
  });

  test("new pins land A–Z among the pins, without moving dragged ones", () => {
    // Untouched A–Z list: stays A–Z.
    expect(
      addPinsByLabel(
        ["buzz.inbox", "buzz.reminders"],
        ["fixture.notes"],
        pages,
      ),
    ).toEqual(["buzz.inbox", "fixture.notes", "buzz.reminders"]);
    // Pins without a page stay last; already pinned ones aren't added twice.
    expect(
      addPinsByLabel(
        ["buzz.inbox", "gone.plugin"],
        ["buzz.reminders", "buzz.inbox"],
        pages,
      ),
    ).toEqual(["buzz.inbox", "buzz.reminders", "gone.plugin"]);
    // A new pin without a page has no label to place it by, so it goes last.
    expect(
      addPinsByLabel(["buzz.inbox", "buzz.reminders"], ["new.plugin"], pages),
    ).toEqual(["buzz.inbox", "buzz.reminders", "new.plugin"]);
  });

  test("a label the sidebar shows in place of a title places the pin", () => {
    const shown = new Map([[reminders.key, "Agenda"]]);
    expect(resolvePluginPins(undefined, builtInOn, pages, shown)).toEqual([
      "buzz.reminders",
      "buzz.inbox",
    ]);
    expect(
      addPinsByLabel(["buzz.inbox"], ["buzz.reminders"], pages, shown),
    ).toEqual(["buzz.reminders", "buzz.inbox"]);
    // A saved order is the person's, whatever the label.
    expect(
      resolvePluginPins(
        ["buzz.inbox", "buzz.reminders"],
        builtInOn,
        pages,
        shown,
      ),
    ).toEqual(["buzz.inbox", "buzz.reminders"]);
  });

  test("A–Z sorts pins by label and keeps pins without a page last", () => {
    expect(
      sortPinsByLabel(
        ["buzz.reminders", "gone.plugin", "fixture.notes", "buzz.inbox"],
        pages,
      ),
    ).toEqual(["buzz.inbox", "fixture.notes", "buzz.reminders", "gone.plugin"]);
  });

  test("unknown built-ins leave pins unresolved", () => {
    expect(resolvePluginPins(undefined, undefined, pages)).toBeUndefined();
  });

  test("the card lists pinned pages in pin order and skips missing plugins", () => {
    expect(
      pinnedPages(pages, ["fixture.notes", "gone.plugin", "buzz.inbox"], ""),
    ).toEqual([notes, inbox]);
  });

  test("the open page shows after the pins while it isn't pinned", () => {
    expect(pinnedPages(pages, ["buzz.inbox"], projects.key)).toEqual([
      inbox,
      projects,
    ]);
    expect(pinnedPages(pages, ["buzz.inbox"], inbox.key)).toEqual([inbox]);
  });

  test("without pins, the card lists every page", () => {
    expect(pinnedPages(pages, undefined, "")).toEqual(orderPages(pages));
  });
});
