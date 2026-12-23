// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useRef, useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { AgentsContext } from "../agents/react";
import type { Agents, Models } from "../agents/service";
import type { ProfileQueries } from "../relay/profile-directory";
import {
  ComposerModels,
  useComposerModels,
  type DraftPicks,
} from "./ComposerModels";
import { ComposerToolMenu } from "./ComposerToolMenu";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const pubkey = "a".repeat(64);
const profiles: ProfileQueries = {
  snapshot: () => new Map(),
  subscribe: () => () => {},
  ensure: async () => {},
};
const media = () => undefined;
const place = { channelId: "chat" };

function agentsWith(models: () => Promise<Models>) {
  const listeners = new Set<() => void>();
  let snapshot = {
    status: "ready",
    agents: [{ pubkey, key: pubkey, name: "Agent A", type: "test/agent" }],
  };
  const types = [{ key: "test/agent", id: "agent", models }];
  return {
    agents: {
      find: (key: string) =>
        snapshot.agents.find((agent) => agent.pubkey === key),
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      snapshot: () => snapshot,
      types: () => types,
    } as unknown as Agents,
    update: () => {
      snapshot = { ...snapshot };
      for (const listener of listeners) listener();
    },
  };
}

/** The control as a row of the folded composer's menu, beside the draft. */
function Folded({ agents, saved }: { agents: Agents; saved?: DraftPicks }) {
  const draft = useRef<HTMLTextAreaElement>(null);
  const [value, setValue] = useState<DraftPicks>(saved ?? {});
  return (
    <AgentsContext.Provider value={agents}>
      <form>
        <textarea aria-label="Draft" ref={draft} />
        <ComposerToolMenu
          hold={() => () => {}}
          settings={
            <ComposerModels
              pubkeys={[pubkey]}
              profiles={profiles}
              media={media}
              value={value}
              disabled={false}
              resettable={!!saved}
              startsThread={false}
              place={place}
              onChange={setValue}
              onResolved={() => {}}
              focusAfterPickerRemoval={() => draft.current?.focus()}
            />
          }
        />
      </form>
    </AgentsContext.Provider>
  );
}

const model = (id: string) => ({ id, label: id, efforts: [] });

async function openFromMenu(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "More tools" }));
  await user.click(await screen.findByRole("menuitem", { name: /^Model/ }));
  return screen.findByRole("dialog", { name: /^Model and effort/ });
}
/** Past the popup's exit, when it hands focus back. */
const closed = async () => {
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await act(() => new Promise((done) => setTimeout(done, 50)));
};

it("leaves focus in the draft when it gets there while the picker opened from the menu closes", async () => {
  const user = userEvent.setup();
  const { agents } = agentsWith(async () => ({
    current: "one",
    models: [model("one"), model("two")],
  }));
  render(<Folded agents={agents} />);
  // Base UI hands focus back after an outside press only where focus() reads
  // `preventScroll`, as browsers do and jsdom doesn't.
  const native = HTMLElement.prototype.focus;
  vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (
    this: HTMLElement,
    options,
  ) {
    void options?.preventScroll;
    native.call(this, options);
  });
  // And the exit takes a moment there.
  let finish = () => {};
  const finished = new Promise<void>((resolve) => (finish = resolve));
  const picker = await openFromMenu(user);
  const animations = vi.fn(() => [{ finished }]);
  Object.defineProperty(picker, "getAnimations", { value: animations });
  await user.click(document.body);
  await waitFor(() => expect(animations).toHaveBeenCalled());
  act(() => screen.getByRole("textbox", { name: "Draft" }).focus());
  await act(async () => finish());
  await closed();
  expect(screen.getByRole("textbox", { name: "Draft" })).toHaveFocus();

  // Closed from the keyboard, focus goes back to the menu's button.
  await openFromMenu(user);
  await user.keyboard("{Escape}");
  await closed();
  expect(screen.getByRole("button", { name: "More tools" })).toHaveFocus();
});

it("leaves focus in the draft when a reset from the menu removes the control", async () => {
  const user = userEvent.setup();
  // One model and no efforts: only the saved pick keeps the control.
  const { agents } = agentsWith(async () => ({
    current: "one",
    models: [model("one")],
  }));
  render(<Folded agents={agents} saved={{ [pubkey]: { model: "gone" } }} />);
  await openFromMenu(user);
  await user.click(
    await screen.findByRole("button", { name: "Reset model and effort" }),
  );
  await closed();
  expect(screen.getByRole("textbox", { name: "Draft" })).toHaveFocus();
});

it("follows and looks up nothing while a composer addresses nobody", async () => {
  const list = vi.fn(async () => ({
    current: "one",
    models: [model("one"), model("two")],
  }));
  const { agents, update } = agentsWith(list);
  const input = {
    pubkeys: [] as readonly string[],
    profiles,
    media,
    value: {},
    onChange: () => {},
    onResolved: () => {},
    startsThread: false,
    place,
  };
  const draws = vi.fn();
  const { rerender, result } = renderHook(
    (given: Parameters<typeof useComposerModels>[0]) => {
      draws();
      return useComposerModels(given);
    },
    {
      initialProps: { ...input, enabled: false },
      wrapper: ({ children }: { children: ReactNode }) => (
        <AgentsContext.Provider value={agents}>
          {children}
        </AgentsContext.Provider>
      ),
    },
  );
  await act(async () => {});
  await act(async () => update());
  expect(draws).toHaveBeenCalledOnce();
  expect(list).not.toHaveBeenCalled();

  // Addressing an agent looks its models up, and follows it again.
  rerender({ ...input, pubkeys: [pubkey], enabled: true });
  await waitFor(() =>
    expect(result.current.choices[0]?.models).toHaveLength(2),
  );
  await act(async () => update());
  expect(list).toHaveBeenCalledTimes(2);
});
