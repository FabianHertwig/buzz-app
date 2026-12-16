/**
 * Parse Slack-style search operators out of a free-text query.
 *
 * Remaining text is the FTS / prefix query. Invalid operator tokens (for example
 * `after:soon`) are left in the text so they still participate in FTS.
 *
 * Name resolution for `from:` / `in:` / `to:` happens at the call site
 * (autocomplete or local channel/user lists). This module only splits syntax.
 *
 * Operators must start at a token boundary (start of string or whitespace). A
 * word-boundary `\b` is intentionally avoided: it also matches after `-` / `/`,
 * which would turn `built-in:react` or `https://x.com/in:foo` into operators.
 */

export type ParsedSearchOperators = {
  /** FTS / prefix query with operators removed. */
  text: string;
  /** Raw `from:` value (pubkey hex, npub, @name, `me`, …), if present. */
  from: string | null;
  /** Raw `in:` value (channel uuid, #name, @person, …), if present. */
  in: string | null;
  /** Raw `to:` value (pubkey hex, npub, @name, `me`, …), if present. */
  to: string | null;
  /** The `is:` kinds named: `dm` and `thread` (a reply). Every one applies. */
  is: readonly SearchIs[];
  /** The `has:` kinds named: `link`. Every one applies. */
  has: readonly SearchHas[];
  /**
   * Inclusive lower bound (unix seconds) from `after:`, `on:` and `during:`:
   * the local start of the named day or period. Several bounds intersect.
   */
  since: number | null;
  /**
   * Inclusive upper bound (unix seconds) from `before:`, `on:` and `during:`.
   * NIP-01 `until` is inclusive, so it is one second before the local start of
   * `before:`'s day or of the day after an `on:`/`during:` period: the named
   * `before:` day itself is not included (Slack-compatible).
   */
  until: number | null;
  /**
   * Date operators (`after:soon`) whose value is not a date. They stay in
   * `text`, so they are still searched for; this lets the caller say so.
   */
  invalidDates: readonly string[];
};

export type SearchIs = "dm" | "thread";
export type SearchHas = "link";
const IS_KINDS: readonly SearchIs[] = ["dm", "thread"];
const HAS_KINDS: readonly SearchHas[] = ["link"];

/**
 * A space between the colon and an `@name` or `#channel` value, as in Slack's
 * `from: @name`. Only a complete value is joined: the sign and a character.
 */
const GAP = String.raw`(?:\s+(?=[@#][^\s"]))?`;

/** `GAP` for an unfinished token at the end of a query: the sign alone is
 * enough, so a picker opens on `from: @` as it does on `from:@`. */
const PROMPT_GAP = String.raw`(?:\s+(?=[@#](?:[^\s"]|$)))?`;

/** Token-start only — not `\b`, which fires after hyphens and slashes. */
const OPERATOR_RE = new RegExp(
  String.raw`(?:^|\s)(?:(from|in|to):${GAP}|(after|before|on|during|is|has):)(\S+)`,
  "gi",
);

/**
 * An unfinished person token at the end of `query`, for a picker: `from:`,
 * `to:` or `in:@`, with its value so far. `from:@` and `to:@` are the same as
 * `from:` and `to:`; `in:` needs the `@` to name a person.
 */
export const PERSON_PROMPT_RE = new RegExp(
  String.raw`(?:^|\s)((?:from|to):${PROMPT_GAP}@?|in:${PROMPT_GAP}@)([^\s]*)$`,
  "gi",
);
/** An unfinished `from:` author at the end of a query. */
export const AUTHOR_PROMPT_RE = new RegExp(
  String.raw`(?:^|\s)from:${PROMPT_GAP}(@?)([^\s]*)$`,
  "gi",
);
/** A finished `from:` author anywhere in a query. */
export const COMPLETED_AUTHOR_RE = new RegExp(
  String.raw`(?:^|\s)from:${GAP}(@?)(\S+)`,
  "gi",
);
/** An unfinished `in:` channel at the end of a query; `in:@` is a person. */
export const CHANNEL_PROMPT_RE = new RegExp(
  String.raw`(?:^|\s)in:${PROMPT_GAP}(?!@)(#?)([^\s]*)$`,
  "gi",
);
/** An unfinished `is:` or `has:` at the end of a query. */
export const FLAG_PROMPT_RE = /(?:^|\s)(is|has):([^\s]*)$/gi;
/** The typed `operator:` tokens of `kind`, to drop when a chip replaces them. */
export const operatorTokenRe = (kind: string) =>
  new RegExp(String.raw`"[^"]*"?|(^|\s)${kind}:${GAP}\S+`, "gi");

const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

/** Local `[start, end)` of a calendar period, in unix seconds. */
function period(year: number, month: number, day?: number) {
  const start = new Date(year, month, day ?? 1);
  const end =
    day === undefined
      ? new Date(year, month + 1, 1)
      : new Date(year, month, day + 1);
  return {
    start: Math.floor(start.getTime() / 1000),
    end: Math.floor(end.getTime() / 1000),
  };
}

/**
 * The local period a date value names: `YYYY-MM-DD`, `today` or `yesterday`;
 * with `periods`, also `YYYY-MM`, `YYYY` and a month name or its first three
 * letters (its latest occurrence that has started). Anything else is null.
 */
function parseDateValue(value: string, periods: boolean, now: Date) {
  const lower = value.toLowerCase();
  // A rolling period, `during:7d`, `2w`, `3m` or `1y`: from that many local
  // days, weeks, months or years before today, through today.
  const rolling = periods ? /^(\d{1,3})([dwmy])$/.exec(lower) : null;
  if (rolling) {
    const count = Number(rolling[1]);
    if (!count) return null;
    const unit = rolling[2];
    const [year, today] = [now.getFullYear(), now.getDate()];
    const days = unit === "d" ? count : unit === "w" ? count * 7 : 0;
    const month =
      now.getMonth() - (unit === "m" ? count : unit === "y" ? count * 12 : 0);
    // A month or year back keeps today's day, or the target month's last day
    // when it is shorter: a month before March 31 is February 28.
    const start = days
      ? new Date(year, month, today - days)
      : new Date(
          year,
          month,
          Math.min(today, new Date(year, month + 1, 0).getDate()),
        );
    return {
      start: Math.floor(start.getTime() / 1000),
      end: period(now.getFullYear(), now.getMonth(), now.getDate()).end,
    };
  }
  if (lower === "today" || lower === "yesterday")
    return period(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() - (lower === "yesterday" ? 1 : 0),
    );
  const match = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(value);
  if (match) {
    const year = Number(match[1]);
    // `Date` reads years below 100 as 19xx.
    if (year < 100) return null;
    const month = match[2] === undefined ? undefined : Number(match[2]) - 1;
    const day = match[3] === undefined ? undefined : Number(match[3]);
    if (day === undefined && !periods) return null;
    if (month === undefined)
      return { start: period(year, 0).start, end: period(year + 1, 0).start };
    if (month < 0 || month > 11) return null;
    if (day === undefined) return period(year, month);
    const date = new Date(year, month, day);
    if (date.getMonth() !== month || date.getDate() !== day) return null;
    return period(year, month, day);
  }
  const month = periods
    ? MONTHS.findIndex(
        (name) =>
          name === lower || (lower.length === 3 && name.startsWith(lower)),
      )
    : -1;
  if (month < 0) return null;
  return period(now.getFullYear() - (month > now.getMonth() ? 1 : 0), month);
}

/**
 * Matches of the global `pattern`, each starting at a token boundary, whose
 * token is outside quotes: quoted text is a phrase, never an operator. An
 * unclosed quote runs to the end.
 */
export function operatorMatches(raw: string, pattern: RegExp) {
  return [...raw.matchAll(pattern)].filter((match) => {
    const start =
      (match.index ?? 0) + match[0].length - match[0].trimStart().length;
    let open = false;
    for (let i = 0; i < start; i++) if (raw[i] === '"') open = !open;
    return !open;
  });
}

/** Drop trailing punctuation so `in:general,` still resolves to `general`. */
function cleanOperatorValue(value: string): string {
  return value.replace(/[.,;:!?]+$/g, "");
}

/**
 * Extract `from:` / `in:` / `to:` / `is:` / `has:` / `after:` / `before:` /
 * `on:` / `during:` operators from `raw`, with dates in `now`'s local timezone.
 *
 * Later `from:` / `in:` / `to:` occurrences win; date bounds intersect, and
 * `is:` / `has:` kinds all apply. An operator whose value is not recognized
 * (a date such as `after:soon`, or `is:other`) and operators inside quotes
 * stay in the returned `text`; unreadable dates are also listed in
 * `invalidDates`.
 *
 * A space may follow `from:` / `in:` / `to:` before an `@name` or `#channel`:
 * `from: @alice` reads as `from:@alice`.
 *
 * Multi-word handles (`from:@Will Pfleger`) are a known limitation: only the
 * first whitespace-delimited token is captured.
 */
export function parseSearchOperators(
  raw: string,
  now = new Date(),
): ParsedSearchOperators {
  let from: string | null = null;
  let inValue: string | null = null;
  let to: string | null = null;
  let since: number | null = null;
  let until: number | null = null;
  const is = new Set<SearchIs>();
  const has = new Set<SearchHas>();
  const invalidDates: string[] = [];

  const kept: string[] = [];
  let lastIndex = 0;

  for (const match of operatorMatches(raw, OPERATOR_RE)) {
    const index = match.index ?? 0;
    kept.push(raw.slice(lastIndex, index));
    lastIndex = index + match[0].length;

    const kind = (match[1] ?? match[2])?.toLowerCase();
    const value = cleanOperatorValue(match[3] ?? "");

    if (kind === "from") {
      from = value;
      continue;
    }
    if (kind === "in") {
      inValue = value;
      continue;
    }
    if (kind === "to") {
      to = value;
      continue;
    }
    if (kind === "is" || kind === "has") {
      const named = value.toLowerCase();
      if (kind === "is" && IS_KINDS.includes(named as SearchIs))
        is.add(named as SearchIs);
      else if (kind === "has" && HAS_KINDS.includes(named as SearchHas))
        has.add(named as SearchHas);
      else kept.push(match[0]);
      continue;
    }
    const range = parseDateValue(value, kind === "during", now);
    if (!range) {
      kept.push(match[0]);
      invalidDates.push(`${kind}:${value}`);
      continue;
    }
    if (kind !== "before") since = Math.max(since ?? range.start, range.start);
    const end = (kind === "before" ? range.start : range.end) - 1;
    if (kind !== "after") until = Math.min(until ?? end, end);
  }

  kept.push(raw.slice(lastIndex));

  return {
    text: kept.join("").replace(/\s+/g, " ").trim(),
    from,
    in: inValue,
    to,
    is: [...is],
    has: [...has],
    since,
    until,
    invalidDates,
  };
}

const WORD_CHAR_RE = /[\p{L}\p{N}]/u;

/**
 * How free text is searched, following the relay's web search syntax
 * (Postgres `websearch_to_tsquery`). A closed `"exact phrase"` or a `-word`
 * exclusion needs full-text search; other text is a typeahead prefix search.
 * `positive` says whether there is a word or phrase to look for, not only
 * exclusions, which would match nearly everything.
 *
 * As in web search, every `"` opens or closes a phrase, even inside a word,
 * and an unclosed one runs to the end. A `-` at the start of a word or phrase
 * (after a space, the start or a closing quote), or alone before one,
 * excludes it. Inside quotes,
 * `-` and `or` are words; outside, `or` between two terms means either.
 */
export function searchTextSyntax(text: string) {
  let fullText = false;
  const terms: { negated: boolean; or: boolean }[] = [];
  const parts = text.split('"');
  let negateNext = false;
  parts.forEach((part, index) => {
    if (index % 2) {
      const phrase = WORD_CHAR_RE.test(part);
      if (phrase && index < parts.length - 1) fullText = true;
      if (phrase) terms.push({ negated: negateNext, or: false });
      negateNext = false;
      return;
    }
    for (const word of part.split(/\s+/)) {
      if (!word) continue;
      // A lone `-` excludes the next word or phrase, across spaces.
      if (word === "-") {
        negateNext = true;
        continue;
      }
      if (!WORD_CHAR_RE.test(word)) {
        negateNext = false;
        continue;
      }
      // Each leading `-` negates once, as in Postgres: `-@staging` excludes,
      // `--help` is two negations, so it is still searched for.
      const minuses = (word.match(/^-*/)?.[0].length ?? 0) + Number(negateNext);
      const negated = minuses % 2 === 1;
      negateNext = false;
      if (negated) fullText = true;
      terms.push({ negated, or: !negated && word.toLowerCase() === "or" });
    }
  });
  const positive = terms.some(
    (term, index) =>
      !term.negated && (!term.or || index === 0 || index === terms.length - 1),
  );
  return { fullText, positive };
}

/** True when `value` names the signed-in viewer (`me` / `@me`). */
export function isViewerHandle(value: string): boolean {
  return normalizeFromHandle(value).toLowerCase() === "me";
}

/**
 * Author-kind filter (`from:people` or `from:agents`/`from:agent`, without `@`).
 * Values starting with `@` stay user lookups so `from:@people` or `from:@agent`
 * still matches a handle.
 */
export function parseAuthorKindFilter(
  value: string,
): "people" | "agents" | undefined {
  const lower = value.toLowerCase();
  if (lower === "people") return "people";
  if (lower === "agents" || lower === "agent") return "agents";
  return undefined;
}

const HEX_PUBKEY_RE = /^[0-9a-f]{64}$/i;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True when `value` is a 64-char hex pubkey (optional `0x` rejected). */
export function isHexPubkey(value: string): boolean {
  return HEX_PUBKEY_RE.test(value);
}

/** Strip a leading `@` from a `from:` value. */
export function normalizeFromHandle(value: string): string {
  return value.startsWith("@") ? value.slice(1) : value;
}

/** Strip a leading `#` from an `in:` value; a bare `@` names nobody yet. */
export function normalizeInChannel(value: string): string {
  return value === "@" ? "" : value.startsWith("#") ? value.slice(1) : value;
}

/** True when `value` is a channel UUID. */
export function isChannelUuid(value: string): boolean {
  return UUID_RE.test(value);
}
