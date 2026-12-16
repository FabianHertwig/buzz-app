import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow, type Theme } from "@tauri-apps/api/window";
import type { createAppearance } from "../../shared/theme/service";

type Appearance = Pick<
  ReturnType<typeof createAppearance>,
  "snapshot" | "subscribe"
>;

/**
 * The see-through Mac window's native blur follows the window's appearance,
 * not Buzz's own light/dark choice, so the window takes Buzz's choice. "System"
 * hands the window back to the system appearance.
 */
export function syncWindowMaterial(
  appearance: Appearance,
  root: HTMLElement = document.documentElement,
) {
  if (!isTauri() || !("windowTranslucent" in root.dataset)) return () => {};
  let applied: Theme | null | undefined;
  const sync = () => {
    const { preference } = appearance.snapshot();
    const theme = preference === "system" ? null : preference;
    if (theme === applied) return;
    applied = theme;
    void getCurrentWindow()
      .setTheme(theme)
      .catch(() => {
        applied = undefined;
      });
  };
  sync();
  return appearance.subscribe(sync);
}
