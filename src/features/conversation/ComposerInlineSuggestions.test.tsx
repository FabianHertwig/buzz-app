// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { Context } from "@deepseek-ai/cordis";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { useEffect, useState } from "react";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { PluginRuntime } from "../../plugins/runtime";
import { EditableInput } from "../messages/EditableInput";
import type { ComposerInputElement } from "../messages/composer-dom";
import type { ComposerSession } from "../messages/composer-session";
import { composerDOMFixture } from "../messages/composer-testing";
import { mentionDraft } from "../messages/mention-draft";
import { ComposerInlineSuggestions } from "./ComposerInlineSuggestions";
import type { InlineSuggester, InlineSuggestionProps } from "./contracts";
import { ConversationService } from "./service";

composerDOMFixture();
afterEach(cleanup);

/** Suggesters registered through the real runtime and conversation service.
 * Each answers every observation from its effect with `answer(text)`. */
async function suggesterPlugin(
  ...suggesters: Readonly<{
    id: string;
    order?: number;
    /** Withdraw each suggestion when the observation changes (default). */
    withdraws?: boolean;
    answer(
      text: string,
      props: InlineSuggestionProps,
    ): string | Promise<string | undefined> | undefined;
    onPublish?(result: ReturnType<InlineSuggestionProps["publish"]>): void;
  }>[]
) {
  const root = new Context();
  const seen: InlineSuggestionProps[] = [];
  const events: string[] = [];
  const contributions: InlineSuggester[] = suggesters.map(
    ({ id, order, withdraws = true, answer, onPublish }) => ({
      id,
      title: id,
      ...(order === undefined ? {} : { order }),
      component: function Fixture(props: InlineSuggestionProps) {
        const { observation, publish } = props;
        // biome-ignore lint/correctness/useExhaustiveDependencies: One answer per observation and publisher.
        useEffect(() => {
          seen.push(props);
          const result = answer(observation.text, props);
          if (!result) return;
          const send = (text: string) => {
            const withdraw = publish({
              text,
              onAccept: () => events.push(`accept ${id}`),
              onDismiss: () => events.push(`dismiss ${id}`),
            });
            onPublish?.(withdraw);
            return withdraw;
          };
          if (typeof result === "string") {
            const withdraw = send(result);
            return (withdraws && withdraw) || undefined;
          }
          let disposed = false;
          let withdraw: ReturnType<InlineSuggestionProps["publish"]> = false;
          void result.then((text) => {
            if (!text) return;
            withdraw = send(text);
            if (disposed && withdraws && withdraw) withdraw();
          });
          return () => {
            disposed = true;
            if (withdraws && withdraw) withdraw();
          };
        }, [observation, publish]);
        return null;
      },
    }),
  );
  const runtime = new PluginRuntime(root, async () => ({
    inject: ["conversation"],
    apply(ctx) {
      for (const suggester of contributions)
        ctx.conversation.registerInlineSuggestion(suggester);
    },
  }));
  const service = new ConversationService(root);
  onTestFinished(async () => {
    await runtime.dispose();
    await root.fiber.dispose();
  });
  const enable = async (enabled: boolean) => {
    await act(async () => {
      runtime.reconcile(
        enabled
          ? [
              {
                manifest: {
                  id: "example.suggester",
                  name: "Suggester",
                  apiVersion: 1 as const,
                },
                enabled: true,
                source: "external" as const,
                revision: "one",
                previous: null,
                reloadable: true,
                error: null,
              },
            ]
          : [],
      );
      await vi.waitFor(() =>
        expect(service.inlineSuggestions.snapshot()).toHaveLength(
          enabled ? suggesters.length : 0,
        ),
      );
    });
  };
  await enable(true);
  return { service, seen, events, enable };
}

const session = {} as ComposerSession;

function mount(
  service: ConversationService,
  initial = "",
  maxLength = 16000,
  channelId = "channel",
) {
  const input: { current: ComposerInputElement | null } = { current: null };
  function Composer() {
    const [draft, setDraft] = useState(() => mentionDraft(initial));
    return (
      <>
        <EditableInput
          ref={input}
          draft={draft}
          value={draft.text}
          disabled={false}
          placeholder="Draft"
          maxLength={maxLength}
          decorationsFor={() => []}
          onFormatsChange={() => {}}
          onEditLink={() => {}}
          onDraftChange={setDraft}
        />
        <ComposerInlineSuggestions
          registry={service.inlineSuggestions}
          input={input}
          enabled
          epoch={channelId}
          session={session}
          scope="test"
          channelId={channelId}
        />
      </>
    );
  }
  render(<Composer />);
  const element = input.current as ComposerInputElement | null;
  if (!element) throw new Error("Editor did not mount");
  act(() => {
    element.focus();
    element.setSelectionRange(initial.length, initial.length);
    document.dispatchEvent(new Event("selectionchange"));
  });
  return {
    input: element,
    type(text: string) {
      act(() => {
        element.insertText(text);
      });
    },
    /** True when the editor claimed the key. */
    press(key: string, init: KeyboardEventInit = {}) {
      let claimed = false;
      act(() => {
        claimed = !fireEvent.keyDown(element, { key, ...init });
      });
      return claimed;
    },
  };
}

const suggested = (input: HTMLElement) =>
  input.querySelector("[data-inline-suggestion]")?.textContent ?? null;
const completeGreeting = (text: string) =>
  "can you".startsWith(text) && text.length >= 3
    ? `${"can you".slice(text.length)} run the tests?`
    : undefined;

it("draws a suggestion after the caret, outside the draft, and Tab inserts it as one undo step", async () => {
  const { service, seen, events } = await suggesterPlugin({
    id: "greeting",
    answer: completeGreeting,
  });
  const h = mount(service);
  h.type("can");
  expect(seen.at(-1)?.observation).toEqual({
    revision: expect.any(Number),
    text: "can",
    start: 3,
    end: 3,
  });
  expect(seen.at(-1)).toMatchObject({ scope: "test", channelId: "channel" });
  expect(suggested(h.input)).toBe(" you run the tests?");
  expect(h.input.value).toBe("can");

  expect(h.press("Tab")).toBe(true);
  expect(h.input.value).toBe("can you run the tests?");
  expect(suggested(h.input)).toBeNull();
  expect(events).toEqual(["accept greeting"]);
  act(() => h.input.undo(false));
  expect(h.input.value).toBe("can");
});

it("hides a suggestion on Escape until the draft changes, and typing replaces it", async () => {
  const { service, events } = await suggesterPlugin({
    id: "greeting",
    answer: completeGreeting,
  });
  const h = mount(service);
  h.type("ca");
  expect(suggested(h.input)).toBeNull();
  h.type("n");
  expect(suggested(h.input)).toBe(" you run the tests?");
  expect(h.press("Escape")).toBe(true);
  expect(suggested(h.input)).toBeNull();
  expect(events).toEqual(["dismiss greeting"]);
  // Nothing drawn: Escape and Tab are left to the composer.
  expect(h.press("Escape")).toBe(false);
  expect(h.press("Tab")).toBe(false);
  expect(h.input.value).toBe("can");

  h.type(" ");
  expect(suggested(h.input)).toBe("you run the tests?");
  h.type("x");
  expect(suggested(h.input)).toBeNull();
  expect(h.input.value).toBe("can x");
});

it("draws only with a collapsed caret at the end and no completion list open", async () => {
  const { service } = await suggesterPlugin({
    id: "greeting",
    answer: completeGreeting,
  });
  const h = mount(service);
  h.type("can");
  expect(suggested(h.input)).not.toBeNull();
  act(() => h.input.setSelectionRange(1, 1));
  expect(suggested(h.input)).toBeNull();
  expect(h.press("Tab")).toBe(false);
  expect(h.input.value).toBe("can");
  act(() => h.input.setSelectionRange(0, 3));
  expect(suggested(h.input)).toBeNull();
  act(() => h.input.setSelectionRange(3, 3));
  expect(suggested(h.input)).toBe(" you run the tests?");

  // A completion list that opens later, without an edit, hides it until it closes.
  act(() => h.input.setAttribute("aria-haspopup", "listbox"));
  await waitFor(() => expect(suggested(h.input)).toBeNull());
  expect(h.press("Tab")).toBe(false);
  act(() => h.input.removeAttribute("aria-haspopup"));
  await waitFor(() => expect(suggested(h.input)).toBe(" you run the tests?"));
});

it("shows the suggester with the lowest order and refuses invalid or stale publications", async () => {
  const { service, seen } = await suggesterPlugin(
    { id: "later", answer: (text) => (text ? " later" : undefined) },
    { id: "first", order: -1, answer: (text) => (text ? " first" : undefined) },
  );
  const h = mount(service);
  h.type("a");
  expect(suggested(h.input)).toBe(" first");

  const props = seen.at(-1);
  if (!props) throw new Error("No suggester observed the draft");
  const publish = (text: string) => {
    let result: ReturnType<InlineSuggestionProps["publish"]> = false;
    act(() => {
      result = props.publish({ text });
    });
    return result;
  };
  for (const text of ["", "two\nlines", "x".repeat(501)])
    expect(publish(text)).toBe(false);
  h.type("b");
  expect(publish(" stale")).toBe(false);
  expect(suggested(h.input)).toBe(" first");
});

it("takes Tab ahead of list indent only while a suggestion shows", async () => {
  const { service } = await suggesterPlugin({
    id: "item",
    answer: (text) => (text.endsWith("two") ? " three" : undefined),
  });
  const h = mount(service, "one\ntwo");
  act(() => {
    h.input.setSelectionRange(0, 7);
    h.input.toggleFormat("bullet_list");
    h.input.setSelectionRange(7, 7);
  });
  expect(suggested(h.input)).toBe(" three");
  expect(h.press("Tab")).toBe(true);
  expect(h.input.querySelector("ul ul")).toBeNull();
  expect(h.input.value).toBe("one\ntwo three");
  expect(h.press("Tab")).toBe(true);
  expect(h.input.querySelector("ul ul")).not.toBeNull();
});

it("hides a suggestion when an IME composition starts", async () => {
  const { service } = await suggesterPlugin({
    id: "greeting",
    answer: completeGreeting,
  });
  const h = mount(service);
  h.type("can");
  expect(suggested(h.input)).not.toBeNull();
  act(() => {
    fireEvent.compositionStart(h.input);
  });
  expect(suggested(h.input)).toBeNull();
});

it("breaks equal-order ties by contribution key, not registration order", async () => {
  const { service } = await suggesterPlugin(
    { id: "zeta", answer: (text) => (text ? " zeta" : undefined) },
    { id: "alpha", answer: (text) => (text ? " alpha" : undefined) },
  );
  const h = mount(service);
  h.type("a");
  expect(suggested(h.input)).toBe(" alpha");
});

it("keeps a published suggestion when the caret moves away and back", async () => {
  let published = false;
  const { service } = await suggesterPlugin({
    id: "once",
    withdraws: false,
    answer: (text) => {
      if (published || text !== "can") return undefined;
      published = true;
      return " you";
    },
  });
  const h = mount(service);
  h.type("can");
  expect(suggested(h.input)).toBe(" you");
  act(() => h.input.setSelectionRange(1, 1));
  expect(suggested(h.input)).toBeNull();
  act(() => h.input.setSelectionRange(3, 3));
  expect(suggested(h.input)).toBe(" you");
});

it("shows the suggestion again after an IME composition is cancelled", async () => {
  const { service } = await suggesterPlugin({
    id: "greeting",
    answer: completeGreeting,
  });
  const h = mount(service);
  h.type("can");
  act(() => {
    fireEvent.compositionStart(h.input);
  });
  expect(suggested(h.input)).toBeNull();
  act(() => {
    fireEvent.compositionEnd(h.input);
  });
  await waitFor(() => expect(suggested(h.input)).toBe(" you run the tests?"));
});

it("does not restore a retired suggester's suggestion with a checkpoint", async () => {
  const { service, events, enable } = await suggesterPlugin({
    id: "empty",
    answer: (text) => (text ? undefined : "Good morning"),
  });
  const h = mount(service);
  expect(suggested(h.input)).toBe("Good morning");
  let restore = () => {};
  act(() => {
    restore = h.input.checkpoint();
  });
  h.type("edit");
  await enable(false);
  act(() => restore());
  expect(h.input.value).toBe("");
  expect(suggested(h.input)).toBeNull();
  expect(h.press("Tab")).toBe(false);
  expect(events).toEqual([]);
});

it("does not report acceptance when the draft cannot take the suggestion", async () => {
  const { service, events } = await suggesterPlugin({
    id: "greeting",
    answer: completeGreeting,
  });
  const h = mount(service, "", 5);
  h.type("can");
  expect(suggested(h.input)).toBe(" you run the tests?");
  expect(h.press("Tab")).toBe(true);
  expect(h.input.value).toBe("can");
  expect(suggested(h.input)).toBeNull();
  expect(events).toEqual([]);
});

it("replaces the placeholder while a suggestion shows in an empty draft", async () => {
  const { service } = await suggesterPlugin({
    id: "empty",
    answer: (text) => (text ? undefined : "Good morning"),
  });
  const h = mount(service);
  expect(suggested(h.input)).toBe("Good morning");
  expect(h.input.querySelector("[data-placeholder]")).toBeNull();
  act(() => h.input.blur());
  expect(suggested(h.input)).toBeNull();
  expect(h.input.querySelector("[data-placeholder]")).not.toBeNull();
});

it("refreshes observation identity on refocus after blur while keeping Escape dismissed", async () => {
  const pending: Array<(text: string | undefined) => void> = [];
  const published: Array<ReturnType<InlineSuggestionProps["publish"]>> = [];
  const { service, seen } = await suggesterPlugin({
    id: "deferred",
    answer: (text) =>
      text === "can"
        ? new Promise<string | undefined>((resolve) => {
            pending.push(resolve);
          })
        : undefined,
    onPublish: (result) => published.push(result),
  });
  const h = mount(service);
  h.type("can");
  expect(pending).toHaveLength(1);
  const beforeBlur = seen.at(-1);
  if (!beforeBlur) throw new Error("No suggester observed the draft");

  act(() => h.input.blur());
  await act(async () => {
    pending.shift()?.(" you");
    await Promise.resolve();
  });
  expect(published).toEqual([false]);
  expect(suggested(h.input)).toBeNull();

  act(() => h.input.focus());
  expect(pending).toHaveLength(1);
  const afterRefocus = seen.at(-1);
  if (!afterRefocus) throw new Error("No suggester observed refocus");
  expect(afterRefocus.observation).not.toBe(beforeBlur.observation);
  expect(afterRefocus.observation.revision).toBe(
    beforeBlur.observation.revision,
  );

  let staleResult: ReturnType<InlineSuggestionProps["publish"]> = false;
  act(() => {
    staleResult = beforeBlur.publish({ text: " stale" });
  });
  expect(staleResult).toBe(false);
  expect(suggested(h.input)).toBeNull();

  await act(async () => {
    pending.shift()?.(" you run the tests?");
    await Promise.resolve();
  });
  expect(published.at(-1)).toEqual(expect.any(Function));
  expect(suggested(h.input)).toBe(" you run the tests?");

  expect(h.press("Escape")).toBe(true);
  expect(suggested(h.input)).toBeNull();
  act(() => h.input.blur());
  act(() => h.input.focus());
  expect(pending).toHaveLength(1);
  await act(async () => {
    pending.shift()?.(" you run the tests?");
    await Promise.resolve();
  });
  expect(suggested(h.input)).toBeNull();
});

it("serves unrelated consumers together: a channel-scoped snippet expander ahead of a general continuation suggester", async () => {
  const { service, events } = await suggesterPlugin(
    {
      id: "saved-replies",
      order: -1,
      answer: (text, props) =>
        props.channelId === "incidents" && text === "status: "
          ? "investigating now, next update in 15m"
          : undefined,
    },
    {
      id: "continuation",
      answer: (text) =>
        text === "status: "
          ? "looks good"
          : text === "can"
            ? " you take a look?"
            : undefined,
    },
  );

  const incidents = mount(service, "", 16000, "incidents");
  incidents.type("status: ");
  expect(suggested(incidents.input)).toBe(
    "investigating now, next update in 15m",
  );
  expect(incidents.press("Tab")).toBe(true);
  expect(incidents.input.value).toBe(
    "status: investigating now, next update in 15m",
  );
  expect(events).toEqual(["accept saved-replies"]);

  cleanup();

  const general = mount(service, "", 16000, "general");
  general.type("status: ");
  expect(suggested(general.input)).toBe("looks good");
  expect(general.press("Tab")).toBe(true);
  expect(general.input.value).toBe("status: looks good");
  expect(events).toEqual(["accept saved-replies", "accept continuation"]);

  cleanup();

  const fallback = mount(service, "", 16000, "incidents");
  fallback.type("can");
  expect(suggested(fallback.input)).toBe(" you take a look?");
});
