/**
 * Splits a command line into words the way a shell would, without expanding
 * anything. Whitespace separates words, '...' is literal, and inside "..."
 * a backslash escapes only " and \. A backslash outside quotes is literal, so
 * Windows paths stay as typed. Returns undefined for an unclosed quote.
 */
export function splitCommand(line: string): string[] | undefined {
  const words: string[] = [];
  let word: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const c = line.charAt(i);
    if (/\s/.test(c)) {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else if (c === "'" || c === '"') {
      const end = c === "'" ? line.indexOf("'", i + 1) : closing(line, i + 1);
      if (end < 0) return undefined;
      const inner = line.slice(i + 1, end);
      word =
        (word ?? "") + (c === "'" ? inner : inner.replace(/\\(["\\])/g, "$1"));
      i = end;
    } else {
      word = (word ?? "") + c;
    }
  }
  if (word !== undefined) words.push(word);
  return words;
}

function closing(line: string, from: number): number {
  for (let i = from; i < line.length; i++) {
    if (line[i] === "\\" && (line[i + 1] === '"' || line[i + 1] === "\\")) i++;
    else if (line[i] === '"') return i;
  }
  return -1;
}

/** Quotes one word so splitCommand gives it back unchanged. */
export function quoteWord(word: string): string {
  const back = splitCommand(word);
  if (back?.length === 1 && back[0] === word) return word;
  return word.includes("'")
    ? `"${word.replace(/["\\]/g, "\\$&")}"`
    : `'${word}'`;
}
