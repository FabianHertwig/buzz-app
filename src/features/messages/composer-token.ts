import type { JsonValue } from "../navigation/targets";

/** A chip a message signs, separate from notification recipients. Folder
 * and skill chips are semantic editor atoms that bundled completion
 * providers create; a `plugin` token is a plugin's chip, in the row above
 * the draft's text, added through its composer accessory's `chips` with
 * `owner` set by the host. The token shape itself is not part of the plugin
 * contract. Extra JSON fields round-trip without interpretation. */
export type ComposerToken = Readonly<
  (
    | { kind: "folder"; id: string; label: string }
    | { kind: "skill"; id: string; label: string; target: string }
    | {
        kind: "plugin";
        id: string;
        label: string;
        /** The contribution key of the composer accessory that owns it. The
         * host sets it; a plugin never names it. */
        owner: string;
        /** What the chip carries, one row each. Its popover lists them, and
         * they ride with the message in its signed chip tag. */
        items?: readonly ComposerChipItem[];
      }
  ) & { readonly [key: string]: JsonValue | undefined }
>;

/** One row a plugin chip carries: `text` is what is sent and shown. */
export type ComposerChipItem = Readonly<{ id: string; text: string }>;

/** A plugin chip's rows: at most 32, unique ids, their text 4 KB of UTF-8
 * all told, with no bidi controls. Extra fields a newer build adds are
 * ignored; the token's 8 KB bound already holds them. */
function validItems(items: unknown) {
  if (items === undefined) return true;
  if (!Array.isArray(items) || items.length > 32) return false;
  const ids = new Set<string>();
  let bytes = 0;
  for (const item of items) {
    if (
      !item ||
      typeof item !== "object" ||
      Array.isArray(item) ||
      typeof item.id !== "string" ||
      !item.id ||
      item.id.length > 256 ||
      /\p{Cc}/u.test(item.id) ||
      ids.has(item.id) ||
      typeof item.text !== "string" ||
      /[\u202a-\u202e\u2066-\u2069]/u.test(item.text)
    )
      return false;
    ids.add(item.id);
    bytes += new TextEncoder().encode(item.text).length;
  }
  return bytes <= 4096;
}
/** A chip's label: one line, at most 256 characters, with no control or
 * bidirectional override characters. */
export const chipLabel = (label: unknown): label is string =>
  typeof label === "string" &&
  !!label.trim() &&
  label.length <= 256 &&
  !/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(label);

/** The chip kinds this build reads; `composerToken` checks each one's shape. */
const KINDS: readonly string[] = ["folder", "skill", "plugin"];

/** Bounded JSON with the fields every chip has, whatever its kind. */
function envelope(value: unknown) {
  try {
    const json = JSON.stringify(value);
    if (!json || new TextEncoder().encode(json).length > 8192) return;
    const token = JSON.parse(json);
    if (
      !token ||
      typeof token !== "object" ||
      Array.isArray(token) ||
      typeof token.kind !== "string" ||
      !/^[a-z][a-z0-9-]*$/.test(token.kind) ||
      typeof token.id !== "string" ||
      !token.id ||
      token.id.length > 4096 ||
      /\p{Cc}/u.test(token.id) ||
      !chipLabel(token.label)
    )
      return;
    return token as { kind: string; [key: string]: unknown };
  } catch {
    return;
  }
}

/** A well-formed chip of a kind a newer build writes. Readers drop it and
 * keep the text it stands for, so the chips this build knows still work
 * beside it. */
export function foreignToken(value: unknown) {
  const token = envelope(value);
  return !!token && !KINDS.includes(token.kind);
}

/** Copy only bounded JSON. A provider cannot retain mutable editor metadata or
 * turn a token into a recipient through a label, prototype or callback. */
export function composerToken(value: unknown): ComposerToken | undefined {
  const token = envelope(value);
  if (!token || !KINDS.includes(token.kind)) return;
  if (
    token.kind === "skill" &&
    (typeof token.target !== "string" || !/^[0-9a-f]{64}$/.test(token.target))
  )
    return;
  if (
    token.kind === "plugin" &&
    (typeof token.owner !== "string" ||
      !token.owner ||
      token.owner.length > 512 ||
      // Free-form hidden context was never released; rows replaced it.
      token.context !== undefined ||
      !validItems(token.items))
  )
    return;
  const freeze = (item: object) => {
    for (const nested of Object.values(item))
      if (nested && typeof nested === "object") freeze(nested);
    Object.freeze(item);
  };
  freeze(token);
  return token as unknown as ComposerToken;
}

/** The text a chip stands for in the draft and the sent message; the chip
 * itself shows its label. An agent invokes a skill as `$name` and opens a
 * folder by its path. */
export function composerTokenText(token: ComposerToken) {
  if (token.kind === "plugin") return token.label;
  return token.kind === "skill" ? `$${token.label}` : token.id;
}

export function composerTokenName(token: ComposerToken) {
  if (token.kind === "plugin") return token.label;
  return `${token.kind === "folder" ? "Folder" : "Skill"} ${token.label}`;
}
