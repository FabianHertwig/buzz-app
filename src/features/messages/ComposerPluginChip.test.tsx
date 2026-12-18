// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type {
  ComposerAccessory,
  ComposerChipItemProps,
} from "../conversation/contracts";
import type { ComposerToken } from "./composer-token";
import { messageTokenTags, tokensTextDigest } from "./message-tokens";
import { MessageChips, PluginChip } from "./ComposerPluginChip";

afterEach(cleanup);

type PluginToken = Extract<ComposerToken, { kind: "plugin" }>;
const token: PluginToken = {
  kind: "plugin",
  id: "plan",
  label: "Launch plan",
  owner: "example/plans",
  items: [
    { id: "ship", text: "Ship it" },
    { id: "notify", text: "Notify partners" },
  ],
};

function accessory(chip: NonNullable<ComposerAccessory["chip"]>) {
  return {
    key: token.owner,
    pluginId: "example",
    revision: "1",
    id: "plans",
    title: "Plans",
    component: () => null,
    chip,
  } as unknown as ComposerAccessory & {
    key: string;
    pluginId: string;
    revision: string;
  };
}

function setup({
  chip = token,
  remove = vi.fn(() => true),
  update = vi.fn(() => true),
  options = {},
}: {
  chip?: PluginToken;
  remove?: () => boolean;
  update?: (token: ComposerToken) => boolean;
  options?: NonNullable<ComposerAccessory["chip"]>;
} = {}) {
  const returnCaret = vi.fn(() => true);
  const entries = [accessory(options)];
  render(
    <>
      <button type="button">Elsewhere</button>
      <PluginChip
        token={chip}
        registry={{ snapshot: () => entries, subscribe: () => () => {} }}
        edit={{ remove, update, returnCaret }}
      />
    </>,
  );
  return { returnCaret, remove, update, entries };
}

it("lists a chip's items in the host's popover, each drawn by the plugin", async () => {
  const user = userEvent.setup();
  function Row({ item }: ComposerChipItemProps) {
    return <strong>{item.text.toUpperCase()}</strong>;
  }
  setup({ options: { renderItem: Row } });
  const chip = screen.getByRole("button", { name: "Launch plan, 2 items" });
  expect(within(chip).getByRole("img", { name: "2 items" })).toHaveTextContent(
    "2",
  );
  await user.click(chip);
  const popover = await screen.findByRole("dialog", { name: "Launch plan" });
  expect(within(popover).getByText("SHIP IT")).toBeInTheDocument();
  // The host says who reads what the chip sends.
  expect(
    within(popover).getByText(
      "Sent with this message. Everyone in this conversation can read it.",
    ),
  ).toBeInTheDocument();
  expect(within(popover).getByText("NOTIFY PARTNERS")).toBeInTheDocument();
  // No Done: Escape closes it.
  expect(
    within(popover).queryByRole("button", { name: "Done" }),
  ).not.toBeInTheDocument();
  await user.keyboard("{Escape}");
  await act(async () => {});
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("draws an item's text where its plugin is gone or fails", async () => {
  const user = userEvent.setup();
  const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
  setup({
    options: {
      renderItem: () => {
        throw new Error("row failed");
      },
    },
  });
  await user.click(
    screen.getByRole("button", { name: "Launch plan, 2 items" }),
  );
  const popover = await screen.findByRole("dialog", { name: "Launch plan" });
  expect(within(popover).getByText("Ship it")).toBeInTheDocument();
  quiet.mockRestore();
});

it("removes one item in place and tells its plugin, keeping the chip", async () => {
  const user = userEvent.setup();
  const onRemoveItem = vi.fn();
  const { update, remove } = setup({ options: { onRemoveItem } });
  await user.click(
    screen.getByRole("button", { name: "Launch plan, 2 items" }),
  );
  await user.click(
    await screen.findByRole("button", { name: "Remove: Notify partners" }),
  );
  expect(update).toHaveBeenCalledWith({
    ...token,
    items: [{ id: "ship", text: "Ship it" }],
  });
  expect(remove).not.toHaveBeenCalled();
  expect(onRemoveItem).toHaveBeenCalledWith(
    { id: "plan", label: "Launch plan", items: token.items },
    "notify",
  );
});

it("names a row's remove control by what it says, not its markup", async () => {
  const user = userEvent.setup();
  const quoted: PluginToken = {
    ...token,
    items: [
      { id: "c", text: "> Support has the macros ready.\nLink the doc." },
    ],
  };
  setup({ chip: quoted });
  await user.click(screen.getByRole("button", { name: "Launch plan" }));
  expect(
    await screen.findByRole("button", {
      name: "Remove: Support has the macros ready.",
    }),
  ).toBeInTheDocument();
});

it("tells apart rows whose remove controls would share a name", async () => {
  const user = userEvent.setup();
  const twice: PluginToken = {
    ...token,
    items: [
      { id: "a", text: "> The same passage\nFirst note" },
      { id: "b", text: "> The same passage\nSecond note" },
      { id: "c", text: "> Another passage\nThird note" },
    ],
  };
  setup({ chip: twice });
  await user.click(
    screen.getByRole("button", { name: "Launch plan, 3 items" }),
  );
  await screen.findByRole("dialog", { name: "Launch plan" });
  expect(
    screen
      .getAllByRole("button", { name: /^Remove: / })
      .map((button) => button.getAttribute("aria-label")),
  ).toEqual([
    "Remove: The same passage (1 of 3)",
    "Remove: The same passage (2 of 3)",
    "Remove: Another passage",
  ]);
});

it("removes the chip with its last item, returning the caret, even once its plugin is gone", async () => {
  const user = userEvent.setup();
  const only: PluginToken = {
    ...token,
    items: [{ id: "ship", text: "Ship it" }],
  };
  const { remove, update, returnCaret, entries } = setup({ chip: only });
  entries.length = 0;
  await user.click(screen.getByRole("button", { name: "Launch plan" }));
  await user.click(
    await screen.findByRole("button", { name: "Remove: Ship it" }),
  );
  expect(remove).toHaveBeenCalledOnce();
  expect(update).not.toHaveBeenCalled();
  expect(returnCaret).toHaveBeenCalled();
});

it("leaves the caret alone when a removal fails", async () => {
  const user = userEvent.setup();
  const only: PluginToken = {
    ...token,
    items: [{ id: "ship", text: "Ship it" }],
  };
  const onRemoveItem = vi.fn();
  const { returnCaret } = setup({
    chip: only,
    remove: vi.fn(() => false),
    options: { onRemoveItem },
  });
  await user.click(screen.getByRole("button", { name: "Launch plan" }));
  await user.click(
    await screen.findByRole("button", { name: "Remove: Ship it" }),
  );
  expect(returnCaret).not.toHaveBeenCalled();
  expect(onRemoveItem).not.toHaveBeenCalled();
});

it("moves focus to the next remove control when a removed row's control held it", async () => {
  const user = userEvent.setup();
  stateful();
  screen.getByRole("button", { name: "Launch plan, 3 items" }).focus();
  await user.keyboard("{Enter}");
  const popover = await screen.findByRole("dialog", { name: "Launch plan" });
  within(popover).getByRole("button", { name: "Remove: Ship it" }).focus();
  await user.keyboard("{Enter}");
  expect(
    within(popover).getByRole("button", { name: "Remove: Notify partners" }),
  ).toHaveFocus();
});

it("keeps focus in the popover when the plugin drops a dependent item with the removed one", async () => {
  const user = userEvent.setup();
  stateful({ dropNext: true });
  screen.getByRole("button", { name: "Launch plan, 3 items" }).focus();
  await user.keyboard("{Enter}");
  const popover = await screen.findByRole("dialog", { name: "Launch plan" });
  within(popover).getByRole("button", { name: "Remove: Ship it" }).focus();
  await user.keyboard("{Enter}");
  expect(within(popover).getAllByRole("listitem")).toHaveLength(1);
  expect(
    within(popover).getByRole("button", { name: "Remove: Publish docs" }),
  ).toHaveFocus();
});

it.each([
  ["as it was", false],
  ["as a new list", true],
])(
  "leaves focus alone when the plugin puts a removed item back %s, even after a later change in length",
  async (_, copy) => {
    const user = userEvent.setup();
    const { setItems } = stateful({ putBack: copy ? "copy" : "same" });
    screen.getByRole("button", { name: "Launch plan, 3 items" }).focus();
    await user.keyboard("{Enter}");
    const popover = await screen.findByRole("dialog", { name: "Launch plan" });
    within(popover).getByRole("button", { name: "Remove: Ship it" }).focus();
    await user.keyboard("{Enter}");
    // The plugin put it back, so no removal took place.
    expect(within(popover).getAllByRole("listitem")).toHaveLength(3);
    const notify = within(popover).getByRole("button", {
      name: "Remove: Notify partners",
    });
    act(() => notify.focus());
    // A later change that leaves the length the removal would have doesn't
    // move focus.
    act(() => setItems(three.slice(0, 2)));
    expect(within(popover).getAllByRole("listitem")).toHaveLength(2);
    expect(notify).toHaveFocus();
  },
);

const three = [
  { id: "ship", text: "Ship it" },
  { id: "notify", text: "Notify partners" },
  { id: "docs", text: "Publish docs" },
];

/** A chip whose draft holds its token, as the composer does; with putBack,
 * its plugin restores the list on hearing of a removal, either as the same
 * list (nothing commits) or as a new one; with dropNext, it also drops the
 * item after the first when the first is removed. */
function stateful({
  putBack,
  dropNext = false,
}: {
  putBack?: "same" | "copy";
  dropNext?: boolean;
} = {}) {
  let setItems: (items: typeof three) => void = () => {};
  const entries = [
    accessory(
      putBack
        ? {
            onRemoveItem: () =>
              setItems(putBack === "copy" ? [...three] : three),
          }
        : dropNext
          ? // Removing the first item takes the one after it too.
            { onRemoveItem: () => setItems(three.slice(2)) }
          : {},
    ),
  ];
  function Draft() {
    const [items, set] = useState(three);
    setItems = set;
    return (
      <PluginChip
        token={{ ...token, items }}
        registry={{ snapshot: () => entries, subscribe: () => () => {} }}
        edit={{
          remove: () => true,
          update: (next) => {
            if (next.kind === "plugin") set([...(next.items ?? [])]);
            return true;
          },
          returnCaret: () => true,
        }}
      />
    );
  }
  render(<Draft />);
  return { setItems: (items: typeof three) => setItems(items) };
}

it("opens from the keyboard with focus on the list, not a remove control", async () => {
  const user = userEvent.setup();
  setup();
  screen.getByRole("button", { name: "Launch plan, 2 items" }).focus();
  await user.keyboard("{Enter}");
  const popover = await screen.findByRole("dialog", { name: "Launch plan" });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  expect(popover).toHaveFocus();
});

it("keeps focus the user moved elsewhere when the popover closes", async () => {
  const user = userEvent.setup();
  const { returnCaret } = setup();
  await user.click(
    screen.getByRole("button", { name: "Launch plan, 2 items" }),
  );
  await screen.findByRole("dialog", { name: "Launch plan" });
  await user.click(screen.getByRole("button", { name: "Elsewhere" }));
  await act(async () => {});
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(returnCaret).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Elsewhere" })).toHaveFocus();
});

it("keeps a chip whose icon fails labelled and openable", async () => {
  const user = userEvent.setup();
  const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
  setup({
    options: {
      icon: () => {
        throw new Error("icon failed");
      },
    },
  });
  await user.click(
    screen.getByRole("button", { name: "Launch plan, 2 items" }),
  );
  expect(
    await screen.findByRole("dialog", { name: "Launch plan" }),
  ).toBeInTheDocument();
  quiet.mockRestore();
});

it("shows a sent message's chips with their items, read-only, to any reader", async () => {
  const user = userEvent.setup();
  const content = "Please review Launch plan";
  const tags = [
    ...messageTokenTags([token, { kind: "folder", id: "/n", label: "n" }]),
    ["buzz-tokens-text", tokensTextDigest(content)],
  ];
  render(
    <MessageChips row={{ chips: { content, tags } }} registry={undefined} />,
  );
  await user.click(
    screen.getByRole("button", { name: "Launch plan, 2 items" }),
  );
  const popover = await screen.findByRole("dialog", { name: "Launch plan" });
  expect(within(popover).getByText("Ship it")).toBeInTheDocument();
  expect(within(popover).queryByRole("button")).not.toBeInTheDocument();
  expect(
    within(popover).queryByText(/Everyone in this conversation/),
  ).not.toBeInTheDocument();
  // Only plugin chips show; folders stay text.
  expect(screen.getAllByRole("button")).toHaveLength(1);
});

it("opens a sent chip from the keyboard and returns focus to it on Escape", async () => {
  const user = userEvent.setup();
  const content = "Please review Launch plan";
  const tags = [
    ...messageTokenTags([token]),
    ["buzz-tokens-text", tokensTextDigest(content)],
  ];
  render(
    <MessageChips row={{ chips: { content, tags } }} registry={undefined} />,
  );
  const chip = screen.getByRole("button", { name: "Launch plan, 2 items" });
  chip.focus();
  await user.keyboard("{Enter}");
  await screen.findByRole("dialog", { name: "Launch plan" });
  await user.keyboard("{Escape}");
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(chip).toHaveFocus();
});

it("draws nothing for chips that no longer match their message's text", () => {
  const tags = [
    ...messageTokenTags([token]),
    ["buzz-tokens-text", tokensTextDigest("Something else")],
  ];
  const { container } = render(
    <MessageChips
      row={{ chips: { content: "Please review Launch plan", tags } }}
      registry={undefined}
    />,
  );
  expect(container).toBeEmptyDOMElement();
});
