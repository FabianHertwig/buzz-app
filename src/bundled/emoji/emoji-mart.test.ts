// @vitest-environment jsdom
import { FrequentlyUsed, SearchIndex } from "emoji-mart";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { mountEmojiMart } from "./emoji-mart";
import { PREVIEW_ACTION_SLOT } from "./add-emoji";
import { SKIN_TONE_SLOT } from "./skin-tone";

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it("cancels Mart's pending theme update when the picker closes", async () => {
  for (const name of ["ResizeObserver", "IntersectionObserver"])
    vi.stubGlobal(
      name,
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  // Frequent names the custom emoji that dispose() deletes from Mart's Data.
  // Only this mount's read is answered, so Mart's module-level Frequent index
  // and its persisted copy stay as the other tests expect them. Mart's types
  // misname `get` as `_get1`.
  const frequent = vi
    .spyOn(FrequentlyUsed as unknown as { get(): string[] }, "get")
    .mockReturnValueOnce(["buzz-custom/fixture/stamp"]);
  onTestFinished(() => frequent.mockRestore());
  // Mart's deferred render runs in a Preact microtask, so a crash there never
  // reaches this test's stack: it surfaces as an unhandled rejection.
  const rejections: unknown[] = [];
  const rejected = (reason: unknown) => rejections.push(reason);
  process.on("unhandledRejection", rejected);
  onTestFinished(() => void process.off("unhandledRejection", rejected));
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = mountEmojiMart({
    host,
    autoFocus: false,
    scope: "fixture",
    perLine: 8,
    emojiSize: 24,
    emojiButtonSize: 36,
    search: "",
    searchSelection: { current: undefined },
    searchChange() {},
    entries: [{ shortcode: "stamp", url: "https://a.test/stamp.png" }],
    media: (url) => url,
    select() {},
    close() {},
  });
  const picker = host.querySelector("em-emoji-picker") as HTMLElement & {
    component?: object;
  };
  await vi.waitFor(() => {
    if (!picker.shadowRoot?.querySelector(`button[title=":stamp:"]`))
      throw new Error("Frequent has not rendered the custom emoji");
  });
  vi.useFakeTimers();
  // A keyboard-navigation mark re-syncs appearance with an unchanged theme;
  // re-setting it would arm Mart's deferred render on every key.
  document.documentElement.dataset.keyboardNavigation = "";
  await Promise.resolve();
  expect(picker).toHaveAttribute("data-keyboard-navigation");
  expect(vi.getTimerCount()).toBe(0);
  delete document.documentElement.dataset.keyboardNavigation;
  await Promise.resolve();
  expect(picker).not.toHaveAttribute("data-keyboard-navigation");
  expect(vi.getTimerCount()).toBe(0);
  const theme = picker.getAttribute("theme") === "dark" ? "light" : "dark";
  picker.setAttribute("theme", theme);
  // The private field dispose() clears; a rename must fail here, not in CI.
  expect(picker.component).toHaveProperty("nextStateTimer");
  dispose();
  expect(vi.getTimerCount()).toBe(0);
  // Were a timer still pending, flush it and let its render settle: Node
  // reports the rejection before the next real task.
  vi.runAllTimers();
  vi.useRealTimers();
  await new Promise((resolve) => setTimeout(resolve));
  expect(rejections).toEqual([]);
});

it("adds fuzzy shortcode matches after Mart's own results", async () => {
  const martSearch = SearchIndex.search;
  for (const name of ["ResizeObserver", "IntersectionObserver"])
    vi.stubGlobal(
      name,
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = mountEmojiMart({
    host,
    autoFocus: false,
    scope: "fixture",
    perLine: 8,
    emojiSize: 24,
    emojiButtonSize: 36,
    search: "",
    searchSelection: { current: undefined },
    searchChange() {},
    entries: ["bufo-pray", "bufo-thumbs-up"].map((shortcode) => ({
      shortcode,
      url: `https://a.test/${shortcode}.png`,
    })),
    media: (url) => url,
    select() {},
    close() {},
  });
  try {
    const root = () => host.querySelector("em-emoji-picker")?.shadowRoot;
    const results = () =>
      [
        ...(root()?.querySelectorAll(
          ".category:not([data-id]) button[aria-posinset]",
        ) ?? []),
      ].map((button) => button.getAttribute("title"));
    const input = await vi.waitFor(() => {
      const element = root()?.querySelector<HTMLInputElement>("input");
      if (!element) throw new Error("Search has not rendered");
      return element;
    });
    const search = (query: string) => {
      input.value = query;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    for (const [query, expected] of [
      ["bufop", ":bufo-pray:"],
      ["bufopray", ":bufo-pray:"],
      [":bufop", ":bufo-pray:"],
      ["bufo_pray", ":bufo-pray:"],
      ["bfpray", ":bufo-pray:"],
      ["bufo p", ":bufo-pray:"],
      ["thumbsup", ":bufo-thumbs-up:"],
      ["pointup", "Index Pointing Up"],
      ["hearteyes", "Smiling Face with Heart-Eyes"],
      ["open_book", "Open Book"],
      ["thumbs up", "Thumbs Up"],
      ["+", "Plus"],
    ] as const) {
      // Clear first so the previous query's rendered results cannot pass this one.
      search("");
      await vi.waitFor(() => expect(results()).toEqual([]));
      search(query);
      await vi.waitFor(() => expect(results(), query).toContain(expected));
      // Mart's multi-word name match stays ahead of fuzzy fallbacks.
      if (query === "thumbs up") expect(results()[0]).toBe("Thumbs Up");
      // A symbol's shortcode (`+1`) stays ahead of its spelled name (`plus`).
      if (query === "+") expect(results()[0]).toBe("Thumbs Up");
    }
  } finally {
    dispose();
  }
  expect(SearchIndex.search).toBe(martSearch);
});

it("ranks the reader's more chosen emoji first among equal matches", async () => {
  const martSearch = SearchIndex.search;
  for (const name of ["ResizeObserver", "IntersectionObserver"])
    vi.stubGlobal(
      name,
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  // More equal `sta` matches than Mart's 90-result limit sort ahead of stamp.
  const crowd = Array.from(
    { length: 95 },
    (_, i) => `sta-${String(i).padStart(2, "0")}`,
  );
  localStorage.setItem(
    "buzz.emoji-usage.v1",
    JSON.stringify({
      "buzz-custom/fixture/stamp": 10,
      "buzz-custom/fixture/books-pile": 9,
      "buzz-custom/fixture/stamp-books": 4,
      "buzz-custom/fixture/stack-of-books-tall": 3,
      "buzz-custom/fixture/stamp_books": 5,
      smile: 10,
      blush: 50,
      "-1": 50,
      studio_microphone: 7,
    }),
  );
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = mountEmojiMart({
    host,
    autoFocus: false,
    scope: "fixture",
    perLine: 8,
    emojiSize: 24,
    emojiButtonSize: 36,
    search: "",
    searchSelection: { current: undefined },
    searchChange() {},
    entries: [
      ...crowd,
      "stack-of-books",
      "stack-of-books-tall",
      "stamp_books",
      "stamp",
      "stamp-books",
      "books-pile",
      "---",
    ].map((shortcode) => ({
      shortcode,
      url: `https://a.test/${shortcode}.png`,
    })),
    media: (url) => url,
    select() {},
    close() {},
  });
  try {
    const root = () => host.querySelector("em-emoji-picker")?.shadowRoot;
    const results = () =>
      [
        ...(root()?.querySelectorAll(
          ".category:not([data-id]) button[aria-posinset]",
        ) ?? []),
      ].map((button) => button.getAttribute("title"));
    const input = await vi.waitFor(() => {
      const element = root()?.querySelector<HTMLInputElement>("input");
      if (!element) throw new Error("Search has not rendered");
      return element;
    });
    const search = async (query: string, first: string) => {
      input.value = "";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await vi.waitFor(() => expect(results()).toEqual([]));
      input.value = query;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await vi.waitFor(() => expect(results()[0], query).toBe(first));
    };
    // A community name prefix ranks with Unicode ones such as Star, so the
    // picked stamp leads unused standard and community `sta` prefixes alike.
    await search("sta", ":stamp:");
    expect(results()).toHaveLength(90);
    // Unchosen equal matches keep Mart's A–Z order behind the chosen ones.
    expect(results().slice(1, 4)).toEqual([
      ":stamp_books:",
      ":stamp-books:",
      ":stack-of-books-tall:",
    ]);
    // An exact name still beats a more chosen prefix match.
    await search("books", "Books");
    // A multi-word query matches no name; picks lead its matches.
    await search("books st", ":stamp_books:");
    // A typed shortcode stays first even when a longer one, or one that
    // differs only by separators, is picked more.
    await search("stack-of-books", ":stack-of-books:");
    await search("stamp-books", ":stamp-books:");
    await search(":stamp-books:", ":stamp-books:");
    // Among keyword matches, which Mart scores by offset, picks lead.
    await search("happy", "Smiling Face with Smiling Eyes");
    // But a name prefix beats a more chosen keyword match.
    await search("sm", "Grinning Face with Smiling Eyes");
    // Punctuation alone makes no name exact, so picks decide.
    await search("-", "Thumbs Down");
    // Fuzzy fallbacks, for queries Mart cannot match, are ordered by picks too.
    await search("stmp", ":stamp:");
    expect(results().slice(1, 3)).toEqual([
      "Studio Microphone",
      ":stamp_books:",
    ]);
  } finally {
    dispose();
  }
  expect(SearchIndex.search).toBe(martSearch);
});

it("previews the hovered emoji by name and shortcode instead of a title hint", async () => {
  for (const name of ["ResizeObserver", "IntersectionObserver"])
    vi.stubGlobal(
      name,
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  const host = document.body.appendChild(document.createElement("div"));
  const skinToneChange = vi.fn();
  const dispose = mountEmojiMart({
    host,
    autoFocus: false,
    preview: true,
    scope: "fixture",
    perLine: 8,
    emojiSize: 24,
    emojiButtonSize: 36,
    search: "",
    searchSelection: { current: undefined },
    searchChange() {},
    entries: [{ shortcode: "shipit", url: "https://a.test/shipit.png" }],
    media: (url) => url,
    select() {},
    close() {},
    skinToneChange,
  });
  try {
    const root = () => host.querySelector("em-emoji-picker")?.shadowRoot;
    const preview = () => root()?.querySelector("#preview");
    const text = () =>
      [".preview-title", ".preview-subtitle", ".preview-placeholder"].map(
        (selector) => preview()?.querySelector(selector)?.textContent ?? null,
      );
    const input = await vi.waitFor(() => {
      const element = root()?.querySelector<HTMLInputElement>("input");
      if (!element || !preview()) throw new Error("Picker has not rendered");
      return element;
    });
    // Idle: no prompt and no stand-in emoji, but the row keeps its place.
    expect(text()).toEqual([null, null, ""]);
    expect(preview()?.querySelector(".emoji-mart-emoji")).toBeNull();
    expect(
      preview()?.querySelector(`slot[name="${PREVIEW_ACTION_SLOT}"]`),
    ).not.toBeNull();
    // The footer, not the category bar, offers the saved default tone.
    expect(
      preview()?.querySelector(`slot[name="${SKIN_TONE_SLOT}"]`),
    ).not.toBeNull();
    expect(root()?.querySelector("#nav .skin-tone")).toBeNull();
    expect(skinToneChange).toHaveBeenLastCalledWith(1, false);
    const search = (query: string) => {
      input.value = query;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    search("shipit");
    const custom = await vi.waitFor(() => {
      const button = root()?.querySelector<HTMLButtonElement>(
        '.category:not([data-id]) button[aria-posinset="1"]',
      );
      if (!button) throw new Error("Results have not rendered");
      return button;
    });
    expect(custom).not.toHaveAttribute("title");
    custom.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    custom.dispatchEvent(new MouseEvent("mouseenter"));
    await vi.waitFor(() =>
      expect(text()).toEqual(["shipit", ":shipit:", null]),
    );
    expect(preview()?.querySelector("img")).toHaveAttribute(
      "src",
      "https://a.test/shipit.png",
    );
    // The preview takes Add emoji's place only while an emoji is shown.
    expect(preview()).toHaveAttribute("data-buzz-previewing");
    search("zzzzqqqq");
    await vi.waitFor(() => expect(text()).toEqual(["", "", null]));
    await vi.waitFor(() =>
      expect(preview()).not.toHaveAttribute("data-buzz-previewing"),
    );
    expect(preview()?.querySelector(".emoji-mart-emoji")).toBeNull();
  } finally {
    dispose();
  }
});

function stubObservers() {
  for (const name of ["ResizeObserver", "IntersectionObserver"])
    vi.stubGlobal(
      name,
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
}

it("preserves search query across a Unicode-only remount", async () => {
  stubObservers();
  const host = document.body.appendChild(document.createElement("div"));
  let query = "";
  const searchChange = vi.fn((value: string) => {
    query = value;
  });
  const searchSelection = { current: undefined };
  const mount = (perLine: number) =>
    mountEmojiMart({
      host,
      autoFocus: false,
      preview: true,
      scope: "unicode-only",
      perLine,
      emojiSize: 24,
      emojiButtonSize: 36,
      search: query,
      searchSelection,
      searchChange,
      entries: [],
      media: (url) => url,
      select() {},
      close() {},
    });
  const disposeFirst = mount(8);
  const firstInput = await vi.waitFor(() => {
    const el = host
      .querySelector("em-emoji-picker")
      ?.shadowRoot?.querySelector<HTMLInputElement>('input[type="search"]');
    if (!el) throw new Error("Picker has not rendered");
    return el;
  });
  firstInput.value = "grinning";
  firstInput.dispatchEvent(new Event("input", { bubbles: true }));
  expect(query).toBe("grinning");

  disposeFirst();
  expect(query).toBe("grinning");
  expect(searchChange).not.toHaveBeenLastCalledWith("");

  const disposeSecond = mount(7);
  try {
    await vi.waitFor(() => {
      const el = host
        .querySelector("em-emoji-picker")
        ?.shadowRoot?.querySelector<HTMLInputElement>('input[type="search"]');
      if (el?.value !== "grinning")
        throw new Error("Restored query has not rendered");
    });
  } finally {
    disposeSecond();
  }
});

it("re-observes skin tone, resets keyboard pos, and isolates stale leases on warm reattach", async () => {
  stubObservers();
  const hostA = document.body.appendChild(document.createElement("div"));
  const hostB = document.body.appendChild(document.createElement("div"));
  const skinToneChangeA = vi.fn();
  const skinToneChangeB = vi.fn();
  const selectA = vi.fn();
  const selectB = vi.fn();

  const disposeA = mountEmojiMart({
    host: hostA,
    autoFocus: false,
    preview: true,
    scope: "warm-cache-test",
    perLine: 8,
    emojiSize: 24,
    emojiButtonSize: 36,
    search: "",
    searchSelection: { current: undefined },
    searchChange() {},
    entries: [],
    media: (url) => url,
    select: selectA,
    close() {},
    skinToneChange: skinToneChangeA,
  });
  const firstPicker = await vi.waitFor(() => {
    const picker = hostA.querySelector("em-emoji-picker");
    const input = picker?.shadowRoot?.querySelector<HTMLInputElement>(
      'input[type="search"]',
    );
    const source = picker?.shadowRoot?.querySelector<HTMLButtonElement>(
      ".buzz-skin-tone-source button",
    );
    if (!picker || !input || !source)
      throw new Error("Picker has not rendered");
    return { picker, input, source };
  });

  // Advance Mart's keyboard position off [-1, -1] before detaching.
  firstPicker.input.dispatchEvent(
    new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
  );
  await vi.waitFor(() => {
    const pos = (
      firstPicker.picker as HTMLElement & {
        component?: { state?: { pos?: [number, number] } };
      }
    ).component?.state?.pos;
    if (!pos || pos[0] < 0) throw new Error("Keyboard pos did not advance");
  });

  // Mount B while A is still mounted (active?.() caches A, B reattaches).
  const disposeB = mountEmojiMart({
    host: hostB,
    autoFocus: false,
    preview: true,
    scope: "warm-cache-test",
    perLine: 8,
    emojiSize: 24,
    emojiButtonSize: 36,
    search: "",
    searchSelection: { current: undefined },
    searchChange() {},
    entries: [],
    media: (url) => url,
    select: selectB,
    close() {},
    skinToneChange: skinToneChangeB,
  });
  try {
    // Reused the exact cached node.
    expect(hostB.querySelector("em-emoji-picker")).toBe(firstPicker.picker);
    // Stale cleanup from A must not detach B's active picker.
    disposeA();
    expect(hostB.querySelector("em-emoji-picker")).toBe(firstPicker.picker);

    // Keyboard pos was reset to [-1, -1]: Enter on empty query inserts nothing.
    await vi.waitFor(() => {
      const pos = (
        firstPicker.picker as HTMLElement & {
          component?: { state?: { pos?: [number, number] } };
        }
      ).component?.state?.pos;
      expect(pos).toEqual([-1, -1]);
    });
    firstPicker.input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(selectB).not.toHaveBeenCalled();

    // Skin-tone observer was reconnected after Mart's setState reset.
    await vi.waitFor(() =>
      expect(skinToneChangeB).toHaveBeenLastCalledWith(1, false),
    );
    firstPicker.source.setAttribute("aria-selected", "true");
    await vi.waitFor(() =>
      expect(skinToneChangeB).toHaveBeenLastCalledWith(1, true),
    );
    firstPicker.source.removeAttribute("aria-selected");
    await vi.waitFor(() =>
      expect(skinToneChangeB).toHaveBeenLastCalledWith(1, false),
    );
  } finally {
    disposeB();
  }
});

it("clears skin-tone prompt overrides and keeps search focus when detached with the tone menu open", async () => {
  stubObservers();
  const hostA = document.body.appendChild(document.createElement("div"));
  const hostB = document.body.appendChild(document.createElement("div"));
  const skinToneChangeB = vi.fn();

  const disposeA = mountEmojiMart({
    host: hostA,
    autoFocus: true,
    preview: true,
    scope: "warm-tone-prompt",
    perLine: 8,
    emojiSize: 24,
    emojiButtonSize: 36,
    search: "",
    searchSelection: { current: undefined },
    searchChange() {},
    entries: [],
    media: (url) => url,
    select() {},
    close() {},
  });
  const first = await vi.waitFor(() => {
    const picker = hostA.querySelector("em-emoji-picker");
    const menuRoot = picker?.shadowRoot?.querySelector<HTMLElement>("#root");
    const source = picker?.shadowRoot?.querySelector<HTMLButtonElement>(
      ".buzz-skin-tone-source button",
    );
    const input = picker?.shadowRoot?.querySelector<HTMLInputElement>(
      'input[type="search"]',
    );
    if (!picker || !menuRoot || !source || !input)
      throw new Error("Picker has not rendered");
    return { picker, menuRoot, source, input };
  });

  // Simulate dismissing while a first-pick skin-tone prompt is open.
  first.menuRoot.style.setProperty("--buzz-tone-1", '"👋"');
  first.source.click();
  await vi.waitFor(() => expect(first.source).toHaveAttribute("aria-selected"));
  disposeA();

  const slotHost = document.createElement("div");
  slotHost.slot = SKIN_TONE_SLOT;
  const slotButton = document.createElement("button");
  slotHost.appendChild(slotButton);

  const disposeB = mountEmojiMart({
    host: hostB,
    autoFocus: true,
    preview: true,
    scope: "warm-tone-prompt",
    perLine: 8,
    emojiSize: 24,
    emojiButtonSize: 36,
    search: "",
    searchSelection: { current: undefined },
    searchChange() {},
    entries: [],
    media: (url) => url,
    select() {},
    close() {},
    skinToneChange: skinToneChangeB,
  });
  try {
    expect(hostB.querySelector("em-emoji-picker")).toBe(first.picker);
    first.picker.appendChild(slotHost);
    await vi.waitFor(() => {
      expect(first.source).not.toHaveAttribute("aria-selected");
      expect(skinToneChangeB).toHaveBeenLastCalledWith(1, false);
    });
    expect(first.menuRoot.style.getPropertyValue("--buzz-tone-1")).toBe("");
    // Focus must stay on the search input rather than moving to the tone button.
    expect(first.picker.shadowRoot?.activeElement).toBe(first.input);
    expect(document.activeElement).not.toBe(slotButton);
  } finally {
    disposeB();
  }
});
