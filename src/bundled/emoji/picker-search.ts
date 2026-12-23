import { Data, type SearchIndex } from "emoji-mart";
import { normalize, rankShortcodes } from "./emoji-search";
import { pickerEmojiUsage } from "./emoji-usage";

type Emoji = { id: string; search: string };
function candidate(emoji: Emoji, shortcode: string) {
  return { emoji, shortcode, normalized: normalize(shortcode) };
}

/** Built on the first query, after Mart has filtered native support and
 * installed this catalog. Never consult the mutable dictionary mid-search. */
function index(values: ReadonlyMap<string, { shortcode: string }>) {
  const emojis: Record<string, Emoji> = Data.emojis;
  const words = [];
  for (const emoji of Object.values(emojis)) {
    if (!emoji.search) continue;
    words.push(candidate(emoji, values.get(emoji.id)?.shortcode ?? emoji.id));
  }
  // Mart doesn't index aliases such as open_book. They participate only
  // in the fuzzy fallback, not ordinary word-prefix matches.
  const fuzzy = [...words];
  for (const [shortcode, id] of Object.entries<string>(Data.aliases)) {
    const emoji = emojis[id];
    if (emoji?.search) fuzzy.push(candidate(emoji, shortcode));
  }
  return { words, fuzzy };
}

export function createPickerSearch(
  values: ReadonlyMap<string, { shortcode: string }>,
) {
  let pool: ReturnType<typeof index> | undefined;
  const search: typeof SearchIndex.search = async (value: string, options) => {
    if (!value?.trim()) return null;
    const limit = options?.maxResults || 90;
    const literal = value.replaceAll(":", "").trim().toLowerCase();
    const query = normalize(literal);
    // Mart 5.6 matches every distinct word prefix in its comma-separated
    // search field. The last word's offset (exact ID first) breaks ties.
    const terms = [
      ...new Set(
        value
          .toLowerCase()
          .replace(/(\w)-/, "$1 ")
          .split(/[\s|,]+/)
          .filter(Boolean),
      ),
    ];
    const last = terms.pop();
    if (!last) return;
    const prefix = `,${last}`;
    const others = terms.map((word) => `,${word}`);
    pool ??= index(values);
    const uses = pickerEmojiUsage();
    const matches = [];
    for (const { emoji, shortcode, normalized } of pool.words) {
      const at = emoji.search.indexOf(prefix);
      if (
        at < 0 ||
        (others.length && !others.every((word) => emoji.search.includes(word)))
      )
        continue;
      const tier =
        shortcode.toLowerCase() === literal
          ? 0
          : query && normalized === query
            ? 1
            : query && normalized.startsWith(query)
              ? 2
              : 3;
      matches.push({
        emoji,
        tier,
        uses: uses(emoji.id),
        score: emoji.id === last ? 0 : at + 1,
      });
    }
    // One sort, not Mart's unbounded sort followed by another for usage.
    // Even an item past the result limit can be the reader's top choice.
    matches.sort(
      (a, b) =>
        a.tier - b.tier ||
        b.uses - a.uses ||
        a.score - b.score ||
        a.emoji.id.localeCompare(b.emoji.id),
    );
    const results = matches.slice(0, limit).map(({ emoji }) => emoji);
    if (results.length >= limit) return results;
    const fuzzy = rankShortcodes(
      query,
      pool.fuzzy,
      ({ shortcode }) => shortcode,
      ({ normalized }) => normalized,
    )
      .map((match) => ({ ...match, uses: uses(match.item.emoji.id) }))
      .sort(
        (a, b) => Math.min(a.tier, 2) - Math.min(b.tier, 2) || b.uses - a.uses,
      );
    const unique = new Set(results);
    for (const { item } of fuzzy) {
      unique.add(item.emoji);
      if (unique.size >= limit) break;
    }
    return [...unique];
  };
  return search;
}
