import { useEffect, useState, useSyncExternalStore } from "react";
import {
  cursorPosition,
  currentMonitor,
  primaryMonitor,
  monitorFromPoint,
  getCurrentWindow,
} from "@tauri-apps/api/window";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { launchVisible, subscribeLaunch } from "../../app/launch";

const KEY = "buzz-mac-welcome-intro.v1";
export function useWelcomeIntro(welcome: boolean) {
  const launching = useSyncExternalStore(subscribeLaunch, launchVisible);
  const [phase, setPhase] = useState<"waiting" | "running" | "done">(() => {
    try {
      return welcome &&
        document.documentElement.dataset.welcomeIntro === "pending" &&
        isTauri() &&
        /Mac/i.test(navigator.platform) &&
        !localStorage.getItem(KEY) &&
        !matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "waiting"
        : "done";
    } catch {
      return "done";
    }
  });
  const active = phase !== "done";
  useEffect(() => {
    if (!welcome) return;
    if (!active) {
      if (document.documentElement.dataset.welcomeIntro === "pending") {
        delete document.documentElement.dataset.welcomeIntro;
        void invoke("plugin:window|show", { label: "main" }).catch(() => {});
      }
      return;
    }
    if (launching) return;
    let cancelled = false;
    // Whether preparation reached the window's show: until then the window is
    // still hidden, and leaving must not take away what shows it.
    let shown = false;
    const finish = () => {
      cancelled = true;
      shown = true;
      delete document.documentElement.dataset.welcomeIntro;
      setPhase("done");
      void getCurrentWindow()
        .show()
        .catch(() => {});
    };
    let timer: number | undefined;
    // A link can replace the landing at any step: a stale run stops after the
    // step under way, without moving, showing or focusing the window the page
    // after it showed.
    const stale = Symbol("stale");
    const live = async <T>(step: Promise<T>) => {
      const value = await step;
      if (cancelled) throw stale;
      return value;
    };
    const prepare = async () => {
      const window = getCurrentWindow();
      const fullscreen = await live(window.isFullscreen());
      await live(invoke("onboarding_preserve_window"));
      if (!fullscreen) {
        const cursor = await live(cursorPosition());
        const monitor =
          (await live(monitorFromPoint(cursor.x, cursor.y))) ??
          (await live(currentMonitor())) ??
          (await live(primaryMonitor()));
        await live(window.unmaximize());
        if (!monitor) throw new Error("Display unavailable");
        // macOS maximize animates even when show follows its resolved promise.
        // Apply the display bounds directly while the window is still hidden.
        await live(window.setPosition(monitor.workArea.position));
        await live(window.setSize(monitor.workArea.size));
      }
      await live(window.show());
      shown = true;
      await live(window.unminimize());
      await live(window.setFocus());
      // Do not consume the one-time intro while another app still owns focus.
      const focusDeadline = performance.now() + 2000;
      while (
        !(await live(window.isFocused())) &&
        performance.now() < focusDeadline
      ) {
        await live(
          new Promise((resolve) => globalThis.window.setTimeout(resolve, 50)),
        );
      }
      if (!(await live(window.isFocused()))) {
        finish();
        return;
      }
      localStorage.setItem(KEY, "seen");
      document.documentElement.dataset.welcomeIntro = "running";
      setPhase("running");
      timer = globalThis.window.setTimeout(finish, 8400);
    };
    void prepare().catch((error) => {
      // A step that failed after the run went stale leaves the window, too.
      if (cancelled) return;
      console.warn("Welcome intro preparation failed", error);
      finish();
    });
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");

    window.addEventListener("keydown", finish, { once: true });
    reduced.addEventListener("change", finish, { once: true });
    return () => {
      cancelled = true;
      clearTimeout(timer);
      window.removeEventListener("keydown", finish);
      reduced.removeEventListener("change", finish);
      // Unmounted before preparation showed the window, as when a link
      // replaces the landing: the flag stays "pending", so the page that
      // replaces it, or the launch fallback, still shows the window.
      if (shown) delete document.documentElement.dataset.welcomeIntro;
    };
  }, [welcome, launching, active]);
  return phase;
}
