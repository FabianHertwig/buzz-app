import {
  pickerCatalog,
  type EmojiMedia,
  type PickerCatalog,
} from "./picker-catalog";
import { forwardTerminalKey as forwardHostKey } from "../../features/shortcuts/terminal-key-event";
import scrollbarStyles from "../../shared/design-system/styles/scrollbars.css?raw";
import searchFieldStyles from "../../shared/design-system/styles/search-field.css?raw";
import { pickerIcons } from "../../shared/design-system/icons/svg";
// Emoji Mart config adapted from block/buzz's shared picker; see NOTICE.md.
import data from "@emoji-mart/data";
import english from "@emoji-mart/data/i18n/en.json";
import { Data, FrequentlyUsed, Picker, SearchIndex } from "emoji-mart";
import type { CustomEmoji } from "../../features/relay/emoji";
import { addEmojiUsage, pickerHistoryKey, frequentEmoji } from "./emoji-usage";
import { PREVIEW_ACTION_SLOT } from "./add-emoji";
import {
  SKIN_TONE_SLOT,
  rememberSkinTone,
  savedSkinTone,
  skinToneUnchosen,
  toneHand,
} from "./skin-tone";
import { rootFontSize, spaciousGrid } from "./picker-layout";

const martSearch = SearchIndex.search;
/** Mart 5.6's private Picker component; `dispose` cancels its prop timer. */
const martComponent = (picker: HTMLElement) =>
  (
    picker as {
      component?: {
        nextStateTimer?: ReturnType<typeof setTimeout>;
        register?: () => void;
        scrollTo?: (target: { row: number }) => void;
        setState?: (
          state: Record<string, unknown>,
          callback?: () => void,
        ) => void;
      };
    }
  ).component;
/** An emoji-mart upgrade that renames the timer would silently reopen the
 * closed-picker crash; say so wherever a theme write should have armed it. */
function checkMartPropTimer(picker: HTMLElement) {
  const component = martComponent(picker);
  if (component && !("nextStateTimer" in component))
    console.error(
      "emoji-mart no longer exposes component.nextStateTimer; dispose() cannot cancel its deferred re-render",
    );
}
// Buzz owns usage history. Mart caches its copy per window, overwriting other
// windows' choices, and counts a pick before the tone prompt confirms it.
Object.assign(FrequentlyUsed, {
  add() {},
  get(props: { maxFrequentRows: number; perLine: number }) {
    // Mart fills this row last, after dropping from the other categories what
    // this client cannot render or this picker does not offer.
    const shown = new Set<string>();
    for (const category of Data?.categories ?? [])
      if (category.id !== "frequent")
        for (const emoji of category.emojis)
          shown.add(typeof emoji === "string" ? emoji : emoji.id);
    return frequentEmoji(props, FrequentlyUsed.DEFAULTS, (id) => shown.has(id));
  },
});
const resolvedTheme = (value: unknown): "light" | "dark" =>
  value === "dark" ? "dark" : "light";

// Idle and with no matches, the footer shows only its actions; the empty grid
// under the query already says nothing matched.
const previewStrings = {
  ...english,
  pick: "",
  search_no_results_1: "",
  search_no_results_2: "",
};
// Unknown IDs render nothing in place of Mart's pointing and crying emoji.
const NO_PREVIEW_EMOJI = "buzz-none";
/** Mart sets `title` only without a preview; identify results by their glyph. */
const resultKey = (button: HTMLButtonElement | undefined) =>
  button?.getAttribute("aria-label") ??
  button?.querySelector("img")?.getAttribute("alt") ??
  "";
// Mart's skin indexes in menu order: Default, then dark to light.
const TONE_ORDER = [1, 6, 5, 4, 3, 2];
const categoryIcons = {
  frequent: { svg: pickerIcons.clock },
  people: { svg: pickerIcons.smiley },
  nature: { svg: pickerIcons["paw-print"] },
  foods: { svg: pickerIcons.orange },
  activity: { svg: pickerIcons.barbell },
  places: { svg: pickerIcons.car },
  objects: { svg: pickerIcons.lightbulb },
  symbols: { svg: pickerIcons.shapes },
  flags: { svg: pickerIcons.flag },
  custom: { svg: pickerIcons.asterisk },
  "buzz-custom": { svg: pickerIcons.asterisk },
};
// At most one picker is live: each mount disposes `active` first, so dispose()
// may delete its scope's entries from Mart's shared Data.emojis without a peer.
let active: (() => void) | undefined;

type PickerLease = {
  colorMode: "light" | "dark" | undefined;
  autoFocus: boolean;
  search: string;
  searchSelection: { current: EmojiSearchSelection | undefined };
  searchChange(value: string): void;
  select(value: string, customEmoji?: string): unknown;
  close(): void;
  skinToneChange?: ((tone: number, open: boolean) => void) | undefined;
  promptedEmoji: string | undefined;
  chosenTone: number | undefined;
  pendingSelection: string | undefined;
  restoringQuery: boolean;
};

// One detached widget at most. The picker owns its shadow DOM and a prepared
// catalog but not its last host, callbacks or session while detached.
let warmCache:
  | {
      key: string;
      doc: Document;
      catalog: PickerCatalog;
      attach(host: HTMLDivElement, lease: PickerLease): () => void;
    }
  | undefined;

export type EmojiSearchSelection = {
  emoji: string | undefined;
  start: number | null;
  end: number | null;
  direction: "forward" | "backward" | "none" | null;
};

/** Mart owns a module-global dictionary/search index. Only one mounted picker
 * may use it; a React remount alone neither removes old emoji nor isolates scope. */
export function mountEmojiMart({
  host,
  colorMode,
  autoFocus = true,
  preview = false,
  scope,
  perLine,
  emojiSize,
  emojiButtonSize,
  navigation,
  search,
  searchSelection,
  searchChange,
  entries,
  media,
  select,
  close,
  skinToneChange,
}: {
  host: HTMLDivElement;
  colorMode?: "light" | "dark" | undefined;
  autoFocus?: boolean;
  /** Show the hovered or keyboard-selected emoji, its name and shortcode. */
  preview?: boolean;
  scope: string;
  perLine: number;
  emojiSize: number;
  emojiButtonSize: number;
  /** Show the category bar; by default, when the grid is wide enough for it. */
  navigation?: boolean;
  search: string;
  searchSelection: { current: EmojiSearchSelection | undefined };
  searchChange(value: string): void;
  entries: readonly CustomEmoji[];
  media: EmojiMedia;
  /** Return false when the host rejects the insertion; it then does not count. */
  select(value: string, customEmoji?: string): unknown;
  close(): void;
  /** With `preview`, the footer's skin-tone action renders the saved tone (1–6). */
  skinToneChange?(tone: number, open: boolean): void;
}) {
  active?.();
  const doc = host.ownerDocument;
  const navPos =
    (navigation ?? spaciousGrid(perLine * emojiButtonSize, rootFontSize(doc)))
      ? "bottom"
      : "none";
  const catalog = pickerCatalog(entries, media, scope, preview);
  const skin = savedSkinTone() ?? 1;
  const key = [
    scope,
    preview,
    perLine,
    emojiSize,
    emojiButtonSize,
    navPos,
    skin,
    pickerHistoryKey(),
  ].join("|");
  const lease: PickerLease = {
    colorMode,
    autoFocus,
    search,
    searchSelection,
    searchChange,
    select,
    close,
    skinToneChange,
    promptedEmoji: undefined,
    chosenTone: undefined,
    pendingSelection: search ? searchSelection.current?.emoji : undefined,
    restoringQuery: false,
  };
  const cached = warmCache;
  warmCache = undefined;
  if (cached?.key === key && cached.doc === doc && cached.catalog === catalog)
    return cached.attach(host, lease);

  let handlers: PickerLease | undefined;
  const { emojis, values } = catalog;
  const picker = new Picker({
    data,
    custom: emojis.length
      ? [{ id: "buzz-custom", name: "Custom", emojis }]
      : [],
    autoFocus: false,
    categoryIcons,
    emojiButtonSize,
    emojiSize,
    dynamicWidth: false,
    maxFrequentRows: 2,
    // Ten category tabs overlap in narrow thread panes; search/scroll still work.
    navPosition: navPos,
    perLine,
    ...(preview
      ? {
          previewPosition: "bottom",
          previewEmoji: NO_PREVIEW_EMOJI,
          noResultsEmoji: NO_PREVIEW_EMOJI,
          i18n: previewStrings,
        }
      : { previewPosition: "none" }),
    set: "native",
    // Mart prefers its saved tone; this covers a tone it could not save.
    skin,
    skinTonePosition: "search",
    // Widget mode follows the host, never the OS independently.
    theme: resolvedTheme(colorMode ?? doc.documentElement.dataset.colorMode),
    onEmojiSelect: (emoji: { native?: string; id?: string }) => {
      if (!handlers || !emoji.id) return;
      if (emoji.native) {
        if (promptSkinTone(emoji.id)) return;
        if (handlers.select(emoji.native) !== false) addEmojiUsage(emoji.id);
        return;
      }
      const custom = values.get(emoji.id);
      if (!custom) return;
      if (handlers.select(custom.literal, custom.shortcode) !== false)
        addEmojiUsage(emoji.id);
    },
  }) as unknown as HTMLElement;
  // The documented web-component attribute updates in place: do not recreate the
  // picker/dictionary (or lose search, focus and scroll) just to change appearance.
  const documentRoot = doc.documentElement;
  const syncAppearance = () => {
    const theme = resolvedTheme(
      handlers?.colorMode ?? documentRoot.dataset.colorMode,
    );
    // Same-value sets still reach Mart's attributeChangedCallback, which arms a
    // deferred re-render. Keyboard-navigation marks must not arm one per key.
    if (picker.getAttribute("theme") !== theme) {
      picker.setAttribute("theme", theme);
      if (import.meta.env.DEV) checkMartPropTimer(picker);
    }
    picker.toggleAttribute(
      "data-keyboard-navigation",
      documentRoot.hasAttribute("data-keyboard-navigation"),
    );
  };
  const themeObserver = new MutationObserver(syncAppearance);
  // Like the legacy picker, own search focus/corrections after async shadow render.
  const root = picker.shadowRoot;
  // A failed thumbnail can stay mounted across opens, even if the request
  // finishes while the picker is detached. Retry only on the next open.
  let failedThumbnail = false;
  root?.addEventListener(
    "error",
    (event) => {
      if (event.target instanceof HTMLImageElement) failedThumbnail = true;
    },
    true,
  );
  const navigationStyle = doc.createElement("style");
  navigationStyle.textContent = `
    :host {
      --font-family: var(--font-sans);
      --font-size: var(--text-body-sm);
      --category-icon-size: 1.125rem;
    }
    #root, input, button {
      color: var(--text-standard);
      font-family: var(--font-sans);
      font-size: var(--text-body-sm);
      line-height: var(--text-body-sm--line-height);
    }
    #root {
      --color-a: var(--text-standard);
      --color-b: var(--text-subtle);
      --color-c: var(--text-metadata);
      --em-color-border: var(--border-standard);
      --em-color-border-over: var(--affordance-subtle-hover);
      --buzz-category-fill: var(--affordance-subtle-hover);
      --buzz-category-icon: var(--text-subtle);
      --buzz-category-icon-selected: var(--text-standard);
      --buzz-category-label: var(--text-subtle);
      background: var(--surface-popover);
      color: var(--text-standard);
      font-family: var(--font-sans);
    }
    #root {
      ${preview ? "--buzz-preview-height: calc(var(--size-control) + 2 * var(--space-2)); --buzz-skin-menu-end: var(--picker-grid-gutter, var(--space-3));" : ""}
      --padding: var(--space-2);
      position: relative;
      width: 100% !important;
    }
    .scroll {
      padding-inline: var(--picker-grid-gutter, var(--space-3));
    }
    .scroll > div {
      width: 100% !important;
    }
    .category .sticky {
      background: var(--surface-popover);
      color: var(--buzz-category-label);
      font-size: var(--text-caption);
      font-weight: var(--type-weight-normal);
      letter-spacing: 0;
      line-height: var(--text-caption--line-height);
    }
    .search.search-field {
      width: calc(100% - 2 * var(--picker-search-margin, var(--space-1)));
      margin: var(--picker-search-top, var(--space-3)) var(--picker-search-margin, var(--space-1)) var(--space-3);
    }
    .search .icon {
      top: auto;
      right: auto;
      left: auto;
      transform: none;
    }
    .search .loupe {
      position: static;
      width: 1rem;
      height: 1rem;
      flex: 0 0 1rem;
      order: 0;
      color: var(--text-metadata);
      opacity: 1;
      pointer-events: none;
    }
    /* Emoji Mart fills every SVG; Tabler outline assets must stay unfilled. */
    svg.icons-tabler-outline {
      fill: none;
    }
    .search .icon svg {
      position: static;
      width: 1rem;
      height: 1rem;
      color: inherit;
    }

    /* The picker is a fixed-height column; without flex-shrink the footer
       collapses to its content, so idle and hovered states differ in height. */
    #preview {
      box-sizing: border-box;
      flex-shrink: 0;
      height: var(--buzz-preview-height);
      gap: var(--space-2);
      padding: var(--space-2) var(--picker-grid-gutter, var(--space-3));
      border-top: 1px solid var(--border-standard);
    }
    #preview::before {
      display: none;
    }
    #preview > .flex-grow {
      min-width: 0;
    }
    #preview > .flex-grow > .flex-auto {
      width: 2rem;
      height: 2rem !important;
    }
    #preview > .flex-grow > .flex-auto + div {
      margin-inline-start: var(--space-3);
    }
    /* Native glyphs match the 2rem custom image cap (the title type size). */
    /* A glyph keeps the inherited body line height (about 1.4x its size),
       which pushes it below center in the 2rem box. */
    #preview .emoji-mart-emoji,
    #preview .emoji-mart-emoji > span {
      display: block;
      line-height: 1;
    }
    /* Exactly the 2rem slot, so a wide glyph cannot crowd the name. */
    #preview .emoji-mart-emoji > span {
      width: 1em;
      font-size: var(--text-title) !important;
    }
    #preview .emoji-mart-emoji img {
      max-width: 2rem !important;
      max-height: 2rem !important;
    }
    #preview .preview-title {
      color: var(--text-standard);
      font-size: var(--text-body-sm);
      font-weight: var(--type-weight-medium);
      line-height: var(--text-body-sm--line-height);
    }
    #preview .preview-subtitle {
      color: var(--text-metadata);
      font-size: var(--text-caption);
      line-height: var(--text-caption--line-height);
    }
    #preview slot {
      flex-shrink: 0;
    }
    /* Slack's footer: Add emoji leads until an emoji is hovered or selected,
       then its preview takes that place; the skin tone stays at the end. */
    #preview slot[name="${PREVIEW_ACTION_SLOT}"]::slotted(*) {
      order: -1;
    }
    #preview[data-buzz-previewing] slot[name="${PREVIEW_ACTION_SLOT}"] {
      display: none;
    }

    .spacer {
      height: 0;
    }
    .spacer + .flex.flex-middle > .flex.flex-auto.flex-center.flex-middle {
      width: 0 !important;
      height: 0 !important;
      overflow: hidden;
      visibility: hidden;
    }
    /* Each custom image loads into a fixed-size row. Keep a late decode from
       laying out the rest of the picker. */
    .category[data-id="buzz-custom"] .row {
      contain: layout paint;
    }
    .category .emoji-mart-emoji img {
      max-width: 2rem !important;
      max-height: 2rem !important;
    }
    /* Fixed columns keep short search rows aligned with Mart's padded category rows. */
    .scroll .category > :not(.sticky) > .flex {
      display: grid;
      grid-template-columns: repeat(${perLine}, ${emojiButtonSize}px);
      justify-content: space-between;
    }
    #nav button {
      position: relative;
      z-index: 1;
      color: var(--buzz-category-icon);
    }
    #nav {
      box-sizing: border-box;
      display: grid;
      width: 100%;
      height: var(--size-control);
      flex-shrink: 0;
      align-items: center;
      padding: 0 var(--padding);
    }
    #nav > .flex.relative > button {
      flex: 1 1 0;
    }
    #nav .buzz-skin-tone-nav-button {
      height: 1.125rem;
      flex: 1 1 0;
      border: 0;
    }

    #nav button::before {
      position: absolute;
      top: 50%;
      left: 50%;
      z-index: -1;
      width: 1.75rem;
      height: 1.75rem;
      border-radius: var(--radius-pill);
      background: transparent;
      content: "";
      pointer-events: none;
      transform: translate(-50%, -50%);
      transition: background-color 120ms ease;
    }
    #nav button[aria-selected] {
      color: var(--buzz-category-icon-selected);
    }
    #nav button[aria-selected]::before {
      background: var(--buzz-category-fill);
    }
    #nav .buzz-skin-tone-nav-button:hover::before,
    #nav .buzz-skin-tone-nav-button[aria-selected]::before {
      background: var(--buzz-category-fill);
    }
    #nav .buzz-skin-tone-nav-button .skin-tone {
      position: relative;
      z-index: 1;
    }
    .skin-tone {
      width: 1rem;
      height: 1rem;
    }
    .buzz-skin-tone-source {
      width: 0 !important;
      height: 0 !important;
      overflow: hidden;
      visibility: hidden;
    }
    #nav .bar {
      display: none;
    }
    #root > .menu {
      background: var(--surface-popover);
      border-color: var(--border-standard);
      border-radius: var(--radius-row);
      padding: var(--space-1);
      box-shadow: var(--shadow-sm);
      backdrop-filter: none;
      top: auto !important;
      /* Open above the footer's skin-tone action, or else the category bar. */
      right: var(--buzz-skin-menu-end, 0.5rem) !important;
      bottom: var(--buzz-preview-height, var(--size-control)) !important;
      left: auto !important;
      z-index: 100 !important;
      transform-origin: 100% 100%;
    }
    .menu .option {
      border-radius: var(--radius-chip);
      padding: var(--space-1) var(--space-1h);
    }
    .menu .option:hover {
      background: var(--affordance-subtle-hover);
      color: var(--text-standard);
    }
    /* Each tone shows as the footer's hand in that tone, not a colour dot. */
    .menu .skin-tone {
      width: auto;
      height: auto;
      overflow: visible;
      border-radius: 0;
      background: none;
      font-family: var(--font-emoji);
      font-size: var(--size-emoji-inline);
      line-height: 1;
    }
    .menu .skin-tone::after {
      display: none;
    }
    /* One row of hands, Default then dark to light; screen readers keep
       each radio's tone name. */
    #root > .menu {
      display: flex;
    }
${TONE_ORDER.map((tone, index) => `    #root > .menu > :nth-child(${tone}) { order: ${index}; }`).join("\n")}
    .menu .option {
      justify-content: center;
    }
    .menu .option > .margin-small-lr {
      display: none;
    }
${[1, 2, 3, 4, 5, 6].map((tone) => `    .menu .skin-tone-${tone}::before { content: var(--buzz-tone-${tone}, "${toneHand(tone)}"); }`).join("\n")}
    /* The saved tone is a fill; a ring marks keyboard focus only. */
    .menu input[type="radio"]:checked + .option {
      background: var(--affordance-selected);
      box-shadow: none;
    }
    :host([data-keyboard-navigation]) .menu input[type="radio"]:focus + .option {
      outline: 2px solid var(--border-focus);
      outline-offset: 2px;
    }
    @media (prefers-reduced-motion: reduce) {
      #nav button::before {
        transition-duration: 0ms;
      }
    }
  ${scrollbarStyles}
  ${searchFieldStyles}
  `;
  root?.appendChild(navigationStyle);
  let skinToneObserver: MutationObserver | undefined;
  let reconnectSkinTone: (() => void) | undefined;
  /** Hide Mart's skin-tone button behind our own trigger, mirroring its state. */
  const proxySkinTone = (
    source: HTMLButtonElement,
    trigger: EventTarget,
    render: (tone: number, open: boolean) => void,
    focus: () => void,
  ) => {
    source.parentElement?.classList.add("buzz-skin-tone-source");
    let menuOpen = source.hasAttribute("aria-selected");
    const sync = () => {
      const open = source.hasAttribute("aria-selected");
      const dot = source.querySelector(".skin-tone")?.className ?? "";
      render(Number(/skin-tone-(\d)/.exec(dot)?.[1] ?? 1), open);
      if (menuOpen && !open) focus();
      menuOpen = open;
    };
    // An open menu closes through Mart's own click handling. Opening stops
    // here: Mart's document listener reads a slotted (light-DOM) trigger as
    // an outside click and would close the menu it just opened.
    trigger.addEventListener("click", (event) => {
      if (source.hasAttribute("aria-selected")) return;
      event.stopPropagation();
      source.click();
    });
    const observe = () => {
      if (!source.isConnected) return;
      skinToneObserver?.disconnect();
      menuOpen = source.hasAttribute("aria-selected");
      skinToneObserver = new MutationObserver(sync);
      skinToneObserver.observe(source, {
        attributes: true,
        childList: true,
        subtree: true,
      });
      sync();
    };
    reconnectSkinTone = observe;
    observe();
  };
  const placeSkinToneInNavigation = (source: HTMLButtonElement) => {
    const navigation = root?.querySelector<HTMLElement>(
      "#nav > .flex.relative",
    );
    const bar = navigation?.querySelector<HTMLElement>(":scope > .bar");
    if (!navigation || !bar) return;
    if (navigation.querySelector(".buzz-skin-tone-nav-button")) return;
    const button = doc.createElement("button");
    button.type = "button";
    button.className = "buzz-skin-tone-nav-button flex flex-center flex-middle";
    button.setAttribute(
      "aria-label",
      source.getAttribute("aria-label") ?? "Choose skin tone",
    );
    button.title = source.title;
    const tone = doc.createElement("span");
    button.appendChild(tone);
    button.addEventListener("mousedown", (event) => event.preventDefault());
    navigation.insertBefore(button, bar);
    proxySkinTone(
      source,
      button,
      (selected, open) => {
        button.toggleAttribute("aria-selected", open);
        tone.className = `skin-tone skin-tone-${selected}`;
      },
      () => button.focus(),
    );
  };
  /** The footer: Add emoji, Mart's preview, then the skin-tone action. */
  const placeFooter = (source: HTMLButtonElement) => {
    const row = root?.querySelector("#preview");
    if (!row) return;
    const slot = (name: string) => {
      const existing = row.querySelector<HTMLSlotElement>(
        `slot[name="${name}"]`,
      );
      if (existing) return { element: existing, created: false };
      const element = doc.createElement("slot");
      element.name = name;
      row.appendChild(element);
      return { element, created: true };
    };
    slot(PREVIEW_ACTION_SLOT);
    // Mark the hovered state from this render observer rather than relying on
    // `:has()` style invalidation inside Mart's shadow root.
    row.toggleAttribute(
      "data-buzz-previewing",
      !!row.querySelector(".emoji-mart-emoji"),
    );
    const tone = slot(SKIN_TONE_SLOT);
    if (!tone.created) return;
    proxySkinTone(
      source,
      tone.element,
      (selected, open) => handlers?.skinToneChange?.(selected, open),
      () =>
        finishSkinTonePrompt() ||
        root
          ?.querySelector<HTMLSlotElement>(`slot[name="${SKIN_TONE_SLOT}"]`)
          ?.assignedElements()[0]
          ?.querySelector("button")
          ?.focus(),
    );
  };
  // Until a default tone is saved, the first pick of an emoji that has tones
  // opens the tone menu showing that emoji; the choice becomes the default.
  // Mart chooses a tone on an option click, or Enter, Space or Tab on its radio.
  const recordTone = (tone: number) => {
    if (!handlers) return;
    handlers.chosenTone = tone;
    rememberSkinTone(tone);
  };
  root?.addEventListener(
    "click",
    (event) => {
      const option =
        event.target instanceof Element
          ? event.target.closest(".menu .option")
          : null;
      const radio = option?.previousElementSibling;
      if (radio instanceof HTMLInputElement) recordTone(Number(radio.value));
    },
    true,
  );
  root?.addEventListener(
    "keydown",
    (event) => {
      const radio = event.target;
      const { code } = event as KeyboardEvent;
      if (
        radio instanceof HTMLInputElement &&
        radio.matches('.menu input[type="radio"]') &&
        (code === "Enter" || code === "Space" || code === "Tab")
      )
        recordTone(Number(radio.value));
    },
    true,
  );
  const toneOptions = [1, 2, 3, 4, 5, 6].map((tone) => `--buzz-tone-${tone}`);
  const promptSkinTone = (id: string | undefined) => {
    if (!handlers || !preview || !skinToneUnchosen()) return false;
    const skins = Data?.emojis[id ?? ""]?.skins;
    const source = root?.querySelector<HTMLButtonElement>(".skin-tone-button");
    const menuRoot = root?.querySelector<HTMLElement>("#root");
    if (!id || !source || !menuRoot || !(skins?.length > 1)) return false;
    for (const [index, name] of toneOptions.entries())
      menuRoot.style.setProperty(
        name,
        JSON.stringify(skins[index]?.native ?? skins[0].native),
      );
    handlers.promptedEmoji = id;
    handlers.chosenTone = undefined;
    source.click();
    return true;
  };
  /** Insert the prompted emoji in the chosen tone; dismissing inserts nothing. */
  const finishSkinTonePrompt = () => {
    if (!handlers) return false;
    const id = handlers.promptedEmoji;
    if (!id) return false;
    handlers.promptedEmoji = undefined;
    const menuRoot = root?.querySelector<HTMLElement>("#root");
    for (const name of toneOptions) menuRoot?.style.removeProperty(name);
    // The choice itself, not whether it saved, separates choosing from dismissing.
    const tone = handlers.chosenTone;
    const native = tone && Data?.emojis[id]?.skins[tone - 1]?.native;
    if (!native) return false;
    if (handlers.select(native) !== false) addEmojiUsage(id);
    return true;
  };
  // Mart clears the preview whenever the pointer leaves an emoji, so crossing
  // the gaps between cells flashed the idle footer. Keep the last preview while
  // the pointer stays in the grid; leaving the grid clears it as before.
  let previewHeld = false;
  const insideGrid = (node: EventTarget | null) =>
    node instanceof Node && !!root?.querySelector(".scroll")?.contains(node);
  root?.addEventListener(
    "mouseleave",
    (event) => {
      const target = event.target;
      if (!(target instanceof Element) || !target.matches(".category button"))
        return;
      previewHeld = insideGrid((event as MouseEvent).relatedTarget);
      if (previewHeld) event.stopPropagation();
    },
    true,
  );
  // Mouseout bubbles from wherever the pointer was, even where an ancestor's
  // mouseleave is not reported, so it is the dependable signal for leaving.
  root?.addEventListener("mouseout", (event) => {
    if (!previewHeld || insideGrid((event as MouseEvent).relatedTarget)) return;
    previewHeld = false;
    // Any emoji's own leave handler clears Mart's preview.
    root
      ?.querySelector(".scroll .category button")
      ?.dispatchEvent(new MouseEvent("mouseleave"));
  });
  // Arrow keys follow the menu's visual order rather than Mart's DOM order.
  root?.addEventListener(
    "keydown",
    (event) => {
      const radio = event.target;
      const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[
        (event as KeyboardEvent).key
      ];
      if (!step || !(radio instanceof HTMLInputElement)) return;
      if (!radio.matches('.menu input[type="radio"]')) return;
      const position = TONE_ORDER.indexOf(Number(radio.value));
      const tone =
        TONE_ORDER[(position + step + TONE_ORDER.length) % TONE_ORDER.length];
      const next = radio
        .closest(".menu")
        ?.querySelector<HTMLInputElement>(`input[value="${tone}"]`);
      if (!next) return;
      event.preventDefault();
      next.checked = true;
      next.focus();
      next.dispatchEvent(new Event("change", { bubbles: true }));
    },
    true,
  );
  const placeSkinTone = () => {
    const source = root?.querySelector<HTMLButtonElement>(".skin-tone-button");
    if (!source) return;
    if (preview) placeFooter(source);
    else placeSkinToneInNavigation(source);
  };
  const installSearchIcon = (
    icon: SVGSVGElement | null | undefined,
    name: "x" | "magnifying-glass",
  ) => {
    if (!icon || icon.dataset.buzzSearchIcon) return;
    const template = doc.createElement("template");
    template.innerHTML = pickerIcons[name];
    const replacement = template.content.firstElementChild;
    if (!replacement) return;
    // Preserve the widget-owned node so its renderer does not insert a second SVG.
    for (const attribute of [...icon.attributes])
      icon.removeAttribute(attribute.name);
    for (const attribute of [...replacement.attributes])
      icon.setAttribute(attribute.name, attribute.value);
    icon.innerHTML = replacement.innerHTML;
    icon.dataset.buzzSearchIcon = name;
    icon.setAttribute("aria-hidden", "true");
  };
  const selectedResult = () =>
    root?.querySelector<HTMLButtonElement>(
      '.category:not([data-id]) button[aria-selected="true"]',
    ) ?? undefined;
  // Set the restored grid position in one render. Walking there by dispatching
  // ArrowRight could repaint the widget 89 times on a resize or reopen.
  const selectionObserver = new MutationObserver(() => {
    const owner = handlers;
    if (!root?.querySelector(".category:not([data-id])")) return;
    selectionObserver.disconnect();
    if (!owner?.pendingSelection) return;
    const target = owner.pendingSelection;
    owner.pendingSelection = undefined;
    const selected = selectedResult();
    if (!selected || resultKey(selected) === target) return;
    const results = root.querySelectorAll<HTMLButtonElement>(
      ".category:not([data-id]) button[aria-posinset]",
    );
    const index = [...results].findIndex(
      (button) => resultKey(button) === target,
    );
    if (index < 0) return;
    const row = Math.floor(index / perLine);
    const component = martComponent(picker);
    component?.setState?.(
      { pos: [row, index % perLine], keyboard: true },
      () => {
        if (handlers === owner) component.scrollTo?.({ row });
      },
    );
  });
  const searchInput = () =>
    root?.querySelector<HTMLInputElement>('input[type="search"]');
  let scroll: HTMLElement | null | undefined;
  const syncControls = () => {
    if (!handlers) return;
    placeSkinTone();
    const field = searchInput()?.parentElement;
    field?.querySelector(".delete")?.setAttribute("data-search-clear", "");
    installSearchIcon(field?.querySelector(".loupe svg"), "magnifying-glass");
    installSearchIcon(field?.querySelector(".delete svg"), "x");
  };
  const controlsObserver = new MutationObserver(syncControls);
  // Only the first connection creates the shadow controls. After that,
  // observe the search field and preview, not hundreds of virtualized cells.
  const initialRender = new MutationObserver(() => {
    const input = searchInput();
    if (!root || !input || !handlers) return;
    initialRender.disconnect();
    scroll = root.querySelector<HTMLElement>(".scroll");
    scroll?.classList.add("buzz-thin-scrollbar");
    input.parentElement?.classList.add("search-field");
    input.dataset.buzzSearchReady = "true";
    input.addEventListener("input", () => {
      if (!handlers) return;
      if (!handlers.restoringQuery) {
        handlers.pendingSelection = undefined;
        handlers.searchSelection.current = undefined;
      }
      handlers.searchChange(input.value);
    });
    // Mart swallows every search key. Reuse the host's original-event handoff
    // (named for xterm) for keys the widget does not own; keep its navigation local.
    input.addEventListener(
      "keydown",
      (event) => {
        if (!handlers) return;
        if (event.isTrusted && event.key.startsWith("Arrow"))
          handlers.pendingSelection = undefined;
        if (
          [
            "ArrowLeft",
            "ArrowRight",
            "ArrowUp",
            "ArrowDown",
            "Enter",
            "Escape",
          ].includes(event.key)
        )
          return;
        const hostWindow = doc.defaultView;
        if (hostWindow && !forwardHostKey(hostWindow, event))
          event.stopImmediatePropagation();
      },
      true,
    );
    input.spellcheck = false;
    input.placeholder = "Search emoji";
    input.setAttribute("aria-label", "Search emoji");
    input.setAttribute("autocorrect", "off");
    input.setAttribute("autocapitalize", "off");
    restoreQuery(input, handlers);
  });
  function restoreQuery(input: HTMLInputElement, handlers: PickerLease) {
    syncControls();
    for (const control of [
      input.parentElement,
      root?.querySelector("#preview"),
    ])
      if (control)
        controlsObserver.observe(control, { childList: true, subtree: true });
    if (handlers.search) {
      if (scroll && handlers.pendingSelection)
        selectionObserver.observe(scroll, { childList: true, subtree: true });
      handlers.restoringQuery = true;
      input.value = handlers.search;
      const range = handlers.searchSelection.current;
      if (range?.start != null && range.end != null)
        input.setSelectionRange(
          range.start,
          range.end,
          range.direction ?? undefined,
        );
      input.dispatchEvent(new Event("input", { bubbles: true }));
      handlers.restoringQuery = false;
    }
    if (handlers.autoFocus) input.focus();
  }

  function attach(container: HTMLDivElement, owner: PickerLease) {
    handlers = owner;
    previewHeld = false;
    syncAppearance();
    themeObserver.observe(documentRoot, {
      attributes: true,
      attributeFilter: ["data-color-mode", "data-keyboard-navigation"],
    });
    SearchIndex.search = catalog.search;
    SearchIndex.reset();
    const component = martComponent(picker);
    if (root && !component) initialRender.observe(root, { childList: true });
    // Mart 5.6 runs init() again on connection, then skips rendering when
    // its disconnected flag is set. Keep that flag: a second render would
    // reprocess the catalog and schedule another grid reset on a timer.
    container.appendChild(picker);
    const input = searchInput();
    if (component && input) {
      const menuRoot = root?.querySelector<HTMLElement>("#root");
      for (const name of toneOptions) menuRoot?.style.removeProperty(name);
      input.value = "";
      component.setState?.(
        {
          theme: resolvedTheme(
            owner.colorMode ?? documentRoot.dataset.colorMode,
          ),
          skin,
          pos: [-1, -1],
          keyboard: false,
          visibleRows: { 0: true },
          searchResults: null,
          showSkins: null,
          tempSkin: null,
        },
        () => {
          if (handlers !== owner) return;
          component.register?.();
          if (scroll) scroll.scrollTop = 0;
          reconnectSkinTone?.();
          // Only now: the reset above drops old results and scrolled rows.
          if (failedThumbnail) {
            failedThumbnail = false;
            for (const image of root?.querySelectorAll("img") ?? []) {
              const src = image.getAttribute("src");
              if (src && image.complete && !image.naturalWidth) {
                // WebKit ignores a direct reassignment of the same URL.
                image.removeAttribute("src");
                image.src = src;
              }
            }
          }
          restoreQuery(input, owner);
        },
      );
    }

    const detach = () => {
      if (handlers !== owner) return;
      const input = searchInput();
      if (input) {
        owner.searchChange(input.value);
        owner.searchSelection.current = {
          emoji:
            owner.pendingSelection ??
            (resultKey(selectedResult()) || undefined),
          start: input.selectionStart,
          end: input.selectionEnd,
          direction: input.selectionDirection,
        };
      }
      handlers = undefined;
      active = undefined;
      initialRender.disconnect();
      controlsObserver.disconnect();
      selectionObserver.disconnect();
      skinToneObserver?.disconnect();
      skinToneObserver = undefined;
      themeObserver.disconnect();
      if (root?.activeElement) container.focus({ preventScroll: true });
      picker.remove();
      clearTimeout(martComponent(picker)?.nextStateTimer);
      // Even a cached DOM node never owns the shared dictionary while
      // closed. Mart's connectedCallback installs its custom data again.
      for (const id of values.keys()) delete Data?.emojis[id];
      if (Data && values.size) {
        const native = (category: { id: string }) =>
          category.id !== "buzz-custom";
        Data.categories = Data.categories.filter(native);
        Data.originalCategories = Data.originalCategories.filter(native);
        const frequent = Data.categories.find(
          (category: { id: string }) => category.id === "frequent",
        );
        if (frequent)
          frequent.emojis = frequent.emojis.filter(
            (id: string) => !values.has(id),
          );
      }
      SearchIndex.search = martSearch;
      SearchIndex.reset();
      const component = martComponent(picker);
      if (
        catalog.reusable &&
        input?.dataset.buzzSearchReady &&
        component?.register &&
        component.setState
      )
        warmCache = { key, doc, catalog, attach };
    };
    active = () => {
      detach();
      owner.close();
    };
    return detach;
  }
  return attach(host, lease);
}
