import type { CustomEmoji } from "../../features/relay/emoji";
import type { RelaySession } from "../../features/relay/session";
import { isStableArray } from "../../shared/freeze-array";
import { customEmojiId } from "./emoji-usage";
import { createPickerSearch } from "./picker-search";

export type EmojiMedia = RelaySession["media"];

type PickerEmoji = {
  id: string;
  name: string;
  search: string;
  skins: { src: string; shortcodes: string }[];
};

function prepare(
  entries: readonly CustomEmoji[],
  media: EmojiMedia,
  scope: string,
  preview: boolean,
) {
  // Encode the (potentially long) scope once, not for each shortcode.
  const prefix = customEmojiId(scope, "");
  const emojis: PickerEmoji[] = [];
  const values = new Map<string, { literal: string; shortcode: string }>();
  for (const { shortcode, url } of entries) {
    const src = media(url, "emoji");
    if (!src) continue;
    const id = prefix + shortcode;
    const literal = `:${shortcode}:`;
    // Shortcodes contain only letters, digits, '_' and '-'. Keep Mart's term
    // offsets (including repetitions) without splitting and rejoining arrays.
    const words = shortcode.replace(/(\w)-/, "$1,");
    const parts = shortcode.replace(/[-_]+/g, ",");
    values.set(id, { literal, shortcode });
    emojis.push({
      id,
      name: preview ? shortcode : literal,
      search: `,${shortcode},${words},${parts},${literal},:${words}:,:${parts}:`,
      skins: [{ src, shortcodes: literal }],
    });
  }
  const reusable =
    !entries.length || (media.stable === true && isStableArray(entries));
  return { emojis, values, reusable, search: createPickerSearch(values) };
}

export type PickerCatalog = ReturnType<typeof prepare>;
const empty = prepare([], () => undefined, "", false);
const catalogs = new WeakMap<
  readonly CustomEmoji[],
  {
    scope: string;
    preview: boolean;
    media: EmojiMedia;
    catalog: PickerCatalog;
  }
>();

/** Only immutable directory snapshots with session-stable URLs are reusable.
 * A bridge can resolve a URL differently without changing its function. */
export function pickerCatalog(
  entries: readonly CustomEmoji[],
  media: EmojiMedia,
  scope: string,
  preview: boolean,
) {
  if (!entries.length) return empty;
  const cached = catalogs.get(entries);
  if (
    cached?.media === media &&
    cached.scope === scope &&
    cached.preview === preview
  )
    return cached.catalog;
  const catalog = prepare(entries, media, scope, preview);
  if (catalog.reusable)
    catalogs.set(entries, { scope, preview, media, catalog });
  return catalog;
}
