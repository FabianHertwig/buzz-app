import { type Message, parseMessageData } from "./message-data";

export const CARD_LAYOUT_SCHEMA = "card-layout";
export const CARD_ICONS = ["pagerduty", "datadog"] as const;
export const ACCENTS = ["danger", "warning", "success", "neutral"] as const;

const MAX_MESSAGE_DATA = 16 * 1024;
const MAX_BLOCKS = 20;
const MAX_URL = 2048;

export type CardIcon = (typeof CARD_ICONS)[number];
export type Accent = (typeof ACCENTS)[number];

export type CardBlock =
  | {
      type: "header";
      text: string;
      icon?: CardIcon | undefined;
      reference?: string | undefined;
      status?: string | undefined;
    }
  | { type: "title"; text: string; url?: string | undefined }
  | { type: "text"; text: string }
  | {
      type: "fields";
      items: { label: string; value: string; url?: string | undefined }[];
    }
  | { type: "context"; items: string[] }
  | { type: "divider" }
  | { type: "actions"; items: { label: string; url: string }[] };

export type CardLayout = {
  label?: string | undefined;
  accent?: Accent | undefined;
  settled: boolean;
  blocks: CardBlock[];
};

class Invalid extends Error {}

function fail(): never {
  throw new Invalid();
}

function object(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
) {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    fail();
  const entries = value as Record<string, unknown>;
  for (const key of Object.keys(entries))
    if (!required.includes(key) && !optional.includes(key)) fail();
  for (const key of required) if (!Object.hasOwn(entries, key)) fail();
  return entries;
}

const INVISIBLE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it strips.
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

function text(value: unknown, max: number) {
  if (typeof value !== "string") fail();
  const visible = value.replace(INVISIBLE, "");
  if (!visible.trim()) fail();
  const characters = Array.from(visible);
  return characters.length > max
    ? `${characters
        .slice(0, max - 1)
        .join("")
        .trimEnd()}…`
    : visible;
}

function absent(value: unknown) {
  return value === undefined || value === null;
}

function optionalText(value: unknown, max: number) {
  return absent(value) ? undefined : text(value, max);
}

function link(value: unknown) {
  if (typeof value !== "string" || value.length > MAX_URL) fail();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    fail();
  }
  if (url.protocol !== "https:" || url.username || url.password) fail();
  return url.href;
}

function optionalLink(value: unknown) {
  return absent(value) ? undefined : link(value);
}

function list<T>(value: unknown, max: number, item: (value: unknown) => T) {
  if (!Array.isArray(value)) fail();
  return value.slice(0, max).map(item);
}

function oneOf<T extends string>(value: unknown, options: readonly T[]) {
  if (absent(value)) return undefined;
  if (!options.includes(value as T)) fail();
  return value as T;
}

function block(value: unknown): CardBlock | undefined {
  const type = (value as { type?: unknown } | null)?.type;
  switch (type) {
    case "header": {
      const b = object(
        value,
        ["type", "text"],
        ["icon", "reference", "status"],
      );
      return {
        type,
        text: text(b.text, 80),
        icon: oneOf(b.icon, CARD_ICONS),
        reference: optionalText(b.reference, 40),
        status: optionalText(b.status, 24),
      };
    }
    case "title": {
      const b = object(value, ["type", "text"], ["url"]);
      return { type, text: text(b.text, 300), url: optionalLink(b.url) };
    }
    case "text": {
      const b = object(value, ["type", "text"]);
      return { type, text: text(b.text, 4000) };
    }
    case "fields": {
      const b = object(value, ["type", "items"]);
      const items = list(b.items, 12, (entry) => {
        const field = object(entry, ["label", "value"], ["url"]);
        return {
          label: text(field.label, 40),
          value: text(field.value, 300),
          url: optionalLink(field.url),
        };
      });
      return items.length ? { type, items } : undefined;
    }
    case "context": {
      const b = object(value, ["type", "items"]);
      const items = list(b.items, 8, (entry) => text(entry, 120));
      return items.length ? { type, items } : undefined;
    }
    case "divider":
      object(value, ["type"]);
      return { type };
    case "actions": {
      const b = object(value, ["type", "items"]);
      const items = list(b.items, 5, (entry) => {
        const action = object(entry, ["label", "url"]);
        return { label: text(action.label, 40), url: link(action.url) };
      });
      return items.length ? { type, items } : undefined;
    }
    default:
      fail();
  }
}

export function validateCardLayout(value: unknown): CardLayout | undefined {
  try {
    const layout = object(value, ["blocks"], ["label", "accent", "settled"]);
    if (!absent(layout.settled) && typeof layout.settled !== "boolean") fail();
    const blocks = list(layout.blocks, MAX_BLOCKS, block).filter(
      (entry) => entry !== undefined,
    );
    if (!blocks.length) fail();
    return {
      label: optionalText(layout.label, 80),
      accent: oneOf(layout.accent, ACCENTS),
      settled: layout.settled === true,
      blocks,
    };
  } catch (error) {
    if (error instanceof Invalid) return;
    throw error;
  }
}

export function parseCardLayout(message: Message): CardLayout | undefined {
  if ((message.messageData?.length ?? 0) > MAX_MESSAGE_DATA) return;
  const payload = parseMessageData(message, CARD_LAYOUT_SCHEMA);
  return payload && validateCardLayout(payload);
}
