export type SidebarSortMode = "alpha" | "recent" | `plugin:${string}`;

export function isSidebarSortMode(value: unknown): value is SidebarSortMode {
  return (
    value === "alpha" ||
    value === "recent" ||
    (typeof value === "string" &&
      value.length <= 512 &&
      /^plugin:[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/.test(
        value,
      ))
  );
}

/** Sidebar-placed pages, such as Activity, ordered among the sections. */
export const SIDEBAR_PAGES_SECTION = "pages";

/** An unsaved card reads as Recent, so new activity surfaces in clipped cards.
 * Every choice is saved explicitly, since older versions read absence as A–Z. */
export function defaultSidebarSort(_group: string): SidebarSortMode {
  return "recent";
}

export function sidebarSortNeedsActivity(mode: SidebarSortMode): boolean {
  return mode === "recent" || mode.startsWith("plugin:");
}
