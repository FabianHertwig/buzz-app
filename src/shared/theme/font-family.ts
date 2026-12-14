/** The family the interface text uses. Code and other monospace text keep theirs. */
export const FONT_FAMILIES = ["inter", "system", "comic-sans"] as const;
export type FontFamily = (typeof FONT_FAMILIES)[number];
export const FONT_FAMILY_KEY = "buzz-font-family.v1";
export const DEFAULT_FONT_FAMILY: FontFamily = "inter";
export const FONT_FAMILY_LABELS: Record<FontFamily, string> = {
  inter: "Inter",
  system: "System",
  "comic-sans": "Comic Sans",
};
export const isFontFamily = (value: unknown): value is FontFamily =>
  FONT_FAMILIES.includes(value as FontFamily);
export const parseFontFamily = (value: unknown): FontFamily =>
  isFontFamily(value) ? value : DEFAULT_FONT_FAMILY;
