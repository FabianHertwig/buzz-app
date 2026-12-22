import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { ComposerMenuRowProps } from "../../features/conversation/contracts";
import type { Entity } from "../../features/repos/destinations";
import { createRecovery } from "../../features/relay/recovery";
import { ResourcePicker } from "./ResourcePicker";

afterEach(cleanup);
// jsdom lays nothing out; the highlighted row scrolls into view.
Element.prototype.scrollIntoView ??= () => {};

const owner = "c".repeat(64);
const repository = {
  type: "repo",
  owner,
  dtag: "game",
  address: `30617:${owner}:game`,
  name: "Game repo",
  description: "",
  event: {} as never,
} satisfies Entity;
const issue = {
  id: "d".repeat(64),
  created_at: 5,
  content: "Fix login",
  tags: [
    ["a", repository.address],
    ["subject", "Fix login"],
  ],
};

/** A menu row as the host draws one, reduced to a button. */
function Row({ label, disabled, onSelect }: ComposerMenuRowProps) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={() => onSelect?.({ keyboard: false })}
    >
      {label}
    </button>
  );
}

function folded(home: () => Promise<unknown>) {
  const release = vi.fn();
  const hold = vi.fn(() => release);
  const focus = vi.fn();
  const insertResource = vi.fn(() => true as const);
  const more = document.createElement("button");
  more.textContent = "More tools";
  document.body.append(more);
  const session = {
    repositories: {
      home: vi.fn(home),
      peekHome: () => undefined,
      load: vi.fn((route: { type: string; tab?: string }) =>
        Promise.resolve(
          route.type === "repo"
            ? { items: route.tab === "prs" ? [] : [issue] }
            : {},
        ),
      ),
    },
  };
  const view = render(
    <ResourcePicker
      session={session as never}
      channelId="channel"
      disabled={false}
      insertResource={insertResource}
      focus={focus}
      menu={{ Row, anchor: () => more, hold }}
    />,
  );
  return { view, more, hold, release, focus, insertResource };
}

it("leaves no menu row when the channel has no repositories", async () => {
  const { more } = folded(() => Promise.resolve({ status: "none" }));
  await waitFor(() =>
    expect(
      screen.queryByRole("menuitem", { name: "Add issue or pull request" }),
    ).toBeNull(),
  );
  expect(screen.queryByRole("button", { name: /issue or pull/ })).toBeNull();
  more.remove();
});

it("opens from the menu's button, holding the fold, and returns there on Escape", async () => {
  const user = userEvent.setup();
  const { more, hold, release } = folded(() =>
    Promise.resolve({ status: "home", repositories: [repository] }),
  );
  const row = await screen.findByRole("menuitem", {
    name: "Add issue or pull request",
  });
  await waitFor(() => expect(row).toBeEnabled());
  // Folded, the toolbar button isn't drawn too.
  expect(screen.queryByRole("button", { name: /issue or pull/ })).toBeNull();
  await user.click(row);
  const dialog = await screen.findByRole("dialog", {
    name: "Add issue or pull request",
  });
  expect(hold).toHaveBeenCalledTimes(1);
  expect(
    await within(dialog).findByRole("button", { name: /^Fix login/ }),
  ).toBeVisible();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(release).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(more).toHaveFocus());
  more.remove();
});

it("returns to the draft after a pick from the menu", async () => {
  const user = userEvent.setup();
  const { more, focus, insertResource, release } = folded(() =>
    Promise.resolve({ status: "home", repositories: [repository] }),
  );
  const row = await screen.findByRole("menuitem", {
    name: "Add issue or pull request",
  });
  await waitFor(() => expect(row).toBeEnabled());
  await user.click(row);
  await user.click(await screen.findByRole("button", { name: /^Fix login/ }));
  await waitFor(() => expect(insertResource).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(release).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(focus).toHaveBeenCalled());
  more.remove();
});

/** Opens the picker from the menu on a failed list, and answers its retry. */
async function retried() {
  const user = userEvent.setup();
  let answer: (home: unknown) => void = () => {};
  const home = vi
    .fn<() => Promise<unknown>>()
    .mockRejectedValueOnce(new Error("offline"))
    .mockReturnValue(new Promise((resolve) => (answer = resolve)));
  const picker = folded(home);
  const row = () =>
    screen.queryByRole("menuitem", { name: "Add issue or pull request" });
  await waitFor(() => expect(row()).toBeEnabled());
  await user.click(row() as HTMLElement);
  await user.click(
    await screen.findByRole("button", { name: "Retry repositories" }),
  );
  await waitFor(() => expect(home).toHaveBeenCalledTimes(2));
  // While it loads, the row and the fold stay, or the picker would go too.
  expect(row()).toBeInTheDocument();
  expect(picker.release).not.toHaveBeenCalled();
  return { ...picker, row, answer: (home: unknown) => act(() => answer(home)) };
}

it("shows the list after a Retry from the menu, still folded", async () => {
  const { more, row, answer, release } = await retried();
  await answer({ status: "home", repositories: [repository] });
  const dialog = await screen.findByRole("dialog", {
    name: "Add issue or pull request",
  });
  expect(
    await within(dialog).findByRole("button", { name: /^Fix login/ }),
  ).toBeVisible();
  expect(row()).toBeInTheDocument();
  expect(release).not.toHaveBeenCalled();
  more.remove();
});

it("leaves the menu and its fold when a Retry finds no repositories", async () => {
  const { more, row, answer, hold, release } = await retried();
  await answer({ status: "none" });
  await waitFor(() => expect(row()).toBeNull());
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(release).toHaveBeenCalledTimes(hold.mock.calls.length);
  more.remove();
});

it("keeps a pending read across a fold, then asks again after sign-in and on a new visit", async () => {
  const recovery = createRecovery([]);
  const refused = Promise.withResolvers<never>();
  const home = vi
    .fn()
    .mockReturnValueOnce(refused.promise)
    .mockResolvedValueOnce({ status: "home", repositories: [repository] })
    .mockResolvedValueOnce({ status: "none" });
  const session = {
    recovery,
    repositories: { home, peekHome: () => undefined },
  };
  const menu = { Row, hold: () => () => {}, anchor: () => null };
  const tool = (folded: boolean) => (
    <ResourcePicker
      key={folded ? "menu" : "toolbar"}
      session={session as never}
      channelId="channel"
      disabled={false}
      insertResource={() => true}
      focus={() => {}}
      menu={folded ? menu : undefined}
    />
  );
  const view = render(tool(false));
  view.rerender(tool(true));
  const row = () =>
    screen.queryByRole("menuitem", { name: "Add issue or pull request" });
  expect(row()).toBeDisabled();
  expect(home).toHaveBeenCalledTimes(1);
  await act(async () =>
    refused.reject(new Error("Federated sign-in is required")),
  );
  expect(row()).toBeEnabled();
  await act(async () => recovery.retryAll());
  expect(home).toHaveBeenCalledTimes(2);
  expect(row()).toBeEnabled();
  view.unmount();
  await act(async () => {});
  render(tool(false));
  await waitFor(() => expect(home).toHaveBeenCalledTimes(3));
  expect(screen.queryByRole("button", { name: /issue or pull/ })).toBeNull();
  recovery.dispose();
});
