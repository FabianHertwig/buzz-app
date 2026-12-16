/** `codex.sh`'s text steps as pure functions, so they run on every OS. */

const NEWLINE = 0x0a;

/** The ChatGPT workspace a sign-in names, as `chatgpt_workspace` read it. */
export function chatgptWorkspace(auth: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(auth);
  } catch {
    return undefined;
  }
  const { auth_mode, tokens, account_id } = (parsed ?? {}) as Record<
    string,
    unknown
  >;
  if (auth_mode !== "chatgpt") return undefined;
  const id =
    account_id ?? (tokens as Record<string, unknown> | undefined)?.account_id;
  return typeof id === "string" && /^[0-9A-Za-z_-]+$/.test(id) ? id : undefined;
}

/**
 * The old `read-window` step over bytes read from the window's start. `page` may run past
 * `count`; `throughLine` takes the record holding the window's last byte
 * through its newline. `align` drops the first, possibly clipped, record and
 * reports its length as `skipped`.
 */
export function windowBytes(
  page: Uint8Array,
  count: number,
  { align = false, throughLine = false } = {},
): { skipped: number; bytes: Uint8Array } {
  let start = 0;
  let skipped = 0;
  if (count <= 0) return { skipped, bytes: page.subarray(0, 0) };
  if (align) {
    const nl = page.indexOf(NEWLINE);
    skipped = Math.min(nl < 0 ? page.length : nl + 1, count);
    start = skipped;
    count -= skipped;
  }
  if (count <= 0) return { skipped, bytes: page.subarray(start, start) };
  let end = start + count;
  if (throughLine) {
    const nl = page.indexOf(NEWLINE, end - 1);
    end = nl < 0 ? page.length : nl + 1;
  }
  return { skipped, bytes: page.subarray(start, Math.min(end, page.length)) };
}
