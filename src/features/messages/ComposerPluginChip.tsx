import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  PopoverPopup,
  PopoverRoot,
  PopoverTitle,
  PopoverTrigger,
} from "../../shared/design-system/ui/Popover";
import { InlineChipFrame } from "../../shared/design-system/ui/InlineChip";
import { CountBadge } from "../../shared/design-system/ui/CountBadge";
import { Button } from "../../shared/design-system/ui/Button";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { XIcon } from "../../shared/design-system/icons";
import type {
  ComposerAccessory,
  ComposerChip,
  ComposerChipItem,
  ContributionReader,
} from "../conversation/contracts";
import { ContributionBoundary } from "../conversation/ContributionBoundary";
import type { ComposerToken } from "./composer-token";
import { chipPlaces, readMessageTokens } from "./message-tokens";
import { markdownRanges } from "./composer-document";
import type { ChannelMessage } from "../relay/contracts";
import styles from "./PluginChip.module.css";

type PluginToken = Extract<ComposerToken, { kind: "plugin" }>;

export const pluginChip = (token: PluginToken): ComposerChip =>
  Object.freeze({
    id: token.id,
    label: token.label,
    ...(token.items !== undefined
      ? { items: token.items.map(({ id, text }) => ({ id, text })) }
      : {}),
  });

/** What a chip in the draft can do to itself; absent in a sent message. */
export type PluginChipEdit = Readonly<{
  /** Deletes this chip only; false once it has left the draft. */
  remove(): boolean;
  /** Replaces this chip in place; false once it has left the draft. */
  update(token: ComposerToken): boolean;
  /** Puts the editor's caret right after this chip; false if it cannot. */
  returnCaret(): boolean;
}>;

/** A plugin's chip, drawn by the host in the draft and in sent messages.
 * Pressing it opens the host's list of what it carries: each item drawn by
 * the owning plugin's `renderItem`, or as its text. In the draft each row has
 * a remove control; a sent message's list is read-only. A chip whose owner is
 * gone still shows its label and its items' text. */
export function PluginChip({
  token,
  registry,
  edit,
}: {
  token: PluginToken;
  registry: ContributionReader<ComposerAccessory> | undefined;
  edit?: PluginChipEdit | undefined;
}) {
  const entries = useSyncExternalStore(
    registry?.subscribe ?? noSubscribe,
    registry?.snapshot ?? none,
    registry?.snapshot ?? none,
  );
  const owner = entries.find((entry) => entry.key === token.owner);
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  // The row whose remove control held focus as it went: focus moves to the
  // control now in its place, or the one before, or the list. Browsers drop
  // focus with the removed control, and WebKit without a focusout, so the
  // popover cannot recover it on its own.
  const refocus = useRef<{ index: number; control: Element } | null>(null);
  useLayoutEffect(() => {
    // Only the next commit answers the removal, only once the control has
    // left, and only to recover focus that was lost: a plugin that put the
    // item back, or a commit that never came, leaves focus wherever it is.
    const pending = refocus.current;
    refocus.current = null;
    if (!pending || pending.control.isConnected) return;
    const active = popup.current?.ownerDocument.activeElement;
    if (active && active !== active.ownerDocument.body && active.isConnected)
      return;
    const controls =
      popup.current?.querySelectorAll<HTMLElement>("[data-remove-item]") ?? [];
    (
      controls[Math.min(pending.index, controls.length - 1)] ?? popup.current
    )?.focus();
  });
  const chip = pluginChip(token);
  const items = chip.items ?? [];
  const Icon = owner?.chip?.icon;
  const RenderItem = owner?.chip?.renderItem;
  const label =
    items.length > 1 ? `${token.label}, ${items.length} items` : token.label;
  const frame = {
    kind: "plugin" as const,
    label: token.label,
    icon: Icon ? (
      <ContributionBoundary fallback={null}>
        <Icon chip={chip} />
      </ContributionBoundary>
    ) : undefined,
    trailing:
      items.length > 1 ? (
        <CountBadge count={items.length} label={`${items.length} items`} />
      ) : undefined,
    "aria-label": label,
  };
  // A sent chip with nothing to list only shows.
  if (!edit && !items.length) return <InlineChipFrame {...frame} />;
  /** Whether focus still belongs to the chip: on its trigger or list, or
   * nowhere. */
  const focusReturning = () => {
    const active = trigger.current?.ownerDocument.activeElement;
    return (
      !active ||
      active === trigger.current ||
      active === active.ownerDocument.body ||
      !!popup.current?.contains(active)
    );
  };
  /** The chip goes with its last item, and the caret takes its place. The
   * owner hears of each removal; removing works whether or not it is still
   * installed, since the draft is the sender's. */
  const removeItem = (item: ComposerChipItem) => {
    if (!edit) return;
    const returning = focusReturning();
    const index = items.indexOf(item);
    const control =
      popup.current?.querySelectorAll("[data-remove-item]")[index];
    const held =
      !!control && control === trigger.current?.ownerDocument.activeElement;
    const rest = items.filter((each) => each.id !== item.id);
    const done = rest.length
      ? edit.update({ ...token, items: rest })
      : edit.remove();
    if (!done) return;
    if (rest.length && held && control) refocus.current = { index, control };
    if (!rest.length && returning) edit.returnCaret();
    const current = registry
      ?.snapshot()
      .find((entry) => entry.key === token.owner);
    try {
      current?.chip?.onRemoveItem?.(chip, item.id);
    } catch (error) {
      console.warn(`Chip ${token.owner} failed to hear a removal`, error);
    }
  };
  const spoken = spokenItems(items.map((item) => item.text));
  return (
    <PopoverRoot open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        ref={trigger}
        render={<InlineChipFrame {...frame} as="button" />}
      />
      <PopoverPopup
        ref={popup}
        aria-label={token.label}
        // The list takes focus, never a remove control.
        initialFocus={popup}
        // In the draft, focus bound for the chip goes on to the text after
        // it, and focus the user moved elsewhere stays there. A sent chip
        // leaves focus to Base UI, which returns it to the chip.
        {...(edit
          ? {
              finalFocus: () => {
                // A function here replaces Base UI's own check, so focus
                // moved elsewhere must be left alone explicitly.
                if (!focusReturning()) return false;
                return !edit.returnCaret();
              },
            }
          : {})}
      >
        <PopoverTitle>{token.label}</PopoverTitle>
        {items.length > 0 && (
          <ul
            className={styles.items}
            // A read-only list has nothing else to focus, so keyboard users
            // reach it to scroll the rows past its height.
            {...(edit
              ? {}
              : { tabIndex: 0, "aria-label": `${token.label} items` })}
          >
            {items.map((item, index) => (
              <li key={item.id} className={styles.item}>
                <div className={styles.itemContent}>
                  {RenderItem ? (
                    <ContributionBoundary fallback={item.text}>
                      <RenderItem chip={chip} item={item} />
                    </ContributionBoundary>
                  ) : (
                    item.text
                  )}
                </div>
                {edit && (
                  <IconButton
                    icon={<XIcon />}
                    size="xs"
                    aria-label={`Remove: ${spoken[index]}`}
                    data-remove-item=""
                    onClick={() => removeItem(item)}
                  />
                )}
              </li>
            ))}
          </ul>
        )}
        {edit && items.length > 0 && (
          <p className={`text-body-sm text-secondary ${styles.audience}`}>
            Sent with this message. Everyone in this conversation can read it.
          </p>
        )}
        {edit && !items.length && (
          <div className={styles.actions}>
            <Button
              size="sm"
              onClick={() => {
                const returning = focusReturning();
                if (edit.remove() && returning) edit.returnCaret();
              }}
            >
              Remove {token.label}
            </Button>
          </div>
        )}
      </PopoverPopup>
    </PopoverRoot>
  );
}

/** A sent message's plugin chips, read from its signed tags, for the
 * message body to draw. */
export type SentChips = Readonly<{
  tokens: readonly PluginToken[];
  registry: ContributionReader<ComposerAccessory> | undefined;
  /** The text the chips were signed with, which can hold more than the
   * text drawn, as a forward's does beside its note. */
  signed: string;
}>;

/** The plugin chips of a message's `chips`; undefined when it has none,
 * or they no longer match its text or don't parse: the text keeps their
 * labels. */
export function sentChips(
  chips: ChannelMessage["chips"],
  registry: ContributionReader<ComposerAccessory> | undefined,
): SentChips | undefined {
  if (!chips) return undefined;
  let tokens: readonly ComposerToken[];
  try {
    tokens = readMessageTokens(chips);
  } catch {
    return undefined;
  }
  const plugins = tokens.filter(
    (token): token is PluginToken => token.kind === "plugin",
  );
  return plugins.length
    ? { tokens: plugins, registry, signed: chips.content }
    : undefined;
}

/** Where each sent chip stands in for its label in `content`: the one place
 * an edit would restore it, outside code and links, and the one place in the
 * text it was signed with. `index` is the chip's place in `chips.tokens`.
 * Placement is the host's today; a plugin choosing its own would decide
 * here. */
export function inlineChipPlaces(content: string, chips: SentChips) {
  const blocked = (text: string) => {
    const { literal, links } = markdownRanges(text);
    return [...literal, ...links];
  };
  const here = chipPlaces(content, chips.tokens, blocked(content));
  if (chips.signed === content) return here;
  const signed = new Set(
    chipPlaces(chips.signed, chips.tokens, blocked(chips.signed)).map(
      (place) => place.index,
    ),
  );
  return here.filter((place) => signed.has(place.index));
}

/** One sent chip, drawn where its label stands: the label is still the
 * text a copy or selection takes. */
export function InlineSentChip({
  chips,
  index,
}: {
  chips: SentChips;
  index: number;
}) {
  const token = chips.tokens[index];
  // Copied whole, it is its label, as a chip in the draft is.
  return token ? (
    <span data-source={token.label}>
      <PluginChip token={token} registry={chips.registry} />
    </span>
  ) : null;
}

/** Sent chips that couldn't stand in for their labels, drawn as they were in
 * the composer with their lists read-only, under the text. */
export function SentChipRow({
  chips,
  skip,
}: {
  chips: SentChips;
  skip?: ReadonlySet<number> | undefined;
}) {
  const rest = chips.tokens.flatMap((token, index) =>
    skip?.has(index) ? [] : [token],
  );
  if (!rest.length) return null;
  return (
    <div className={styles.messageChips}>
      {rest.map((token) => (
        <PluginChip
          key={`${token.owner}\n${token.id}`}
          token={token}
          registry={chips.registry}
        />
      ))}
    </div>
  );
}

/** A draft's plugin chips that stand outside its text, such as those an edit
 * couldn't bring back into it, drawn under the editor as a sent message's
 * row is, each with the remove controls a chip in the text has. */
export function AsideChipRow({
  tokens,
  registry,
  edit,
}: {
  tokens: readonly PluginToken[];
  registry: ContributionReader<ComposerAccessory> | undefined;
  edit: (token: PluginToken) => PluginChipEdit;
}) {
  if (!tokens.length) return null;
  return (
    <div className={styles.messageChips}>
      {tokens.map((token) => (
        <PluginChip
          key={`${token.owner}\n${token.id}`}
          token={token}
          registry={registry}
          edit={edit(token)}
        />
      ))}
    </div>
  );
}

/** A sent message's plugin chips in a row under where its text would be, for
 * a body drawn without one. */
export function MessageChips({
  row,
  registry,
}: {
  row: Pick<ChannelMessage, "chips">;
  registry: ContributionReader<ComposerAccessory> | undefined;
}) {
  const chips = sentChips(row.chips, registry);
  return chips ? <SentChipRow chips={chips} /> : null;
}

/** An item as its remove control names it: its first line that says
 * something, without quote, list or heading markers, cut short. */
function spokenItem(text: string) {
  const line =
    text
      .split("\n")
      .map((each) =>
        each.replace(/^\s*(?:>\s*|[-*+]\s+|#{1,6}\s+)+/, "").trim(),
      )
      .find(Boolean) ?? "";
  const chars = Array.from(line);
  return chars.length > 80 ? `${chars.slice(0, 79).join("")}…` : line || "item";
}

/** Each row's name for its remove control; rows that would share one are
 * told apart by their place in the list. */
function spokenItems(texts: readonly string[]) {
  const names = texts.map(spokenItem);
  return names.map((name, index) =>
    names.indexOf(name) !== names.lastIndexOf(name)
      ? `${name} (${index + 1} of ${names.length})`
      : name,
  );
}

const none = () => noEntries;
const noEntries: readonly never[] = [];
const noSubscribe = () => () => {};
