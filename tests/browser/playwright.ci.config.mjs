import { defineConfig } from "@playwright/test";
import config from "./playwright.config.mjs";

// Linux WebKit is built without MediaRecorder. Those cases run with the local
// config in the required macOS job; Chromium still records on Linux.
// The documented @local-webkit measurements remain local-only.
// Keep DOM snapshots, logs, and failure screenshots on functional CI journeys,
// but skip the action-by-action trace screenshot filmstrip across passing tests.
const ciFunctionalTrace = { mode: "retain-on-failure", screenshots: false };

export default defineConfig({
  ...config,
  // Only the eight-core functional CI jobs opt into extra workers.
  workers: Number(process.env.BUZZ_BROWSER_WORKERS || config.workers),
  projects: config.projects.map((project) =>
    project.name === "webkit-measurements"
      ? { ...project, grepInvert: /@local-webkit/ }
      : project.name === "webkit"
        ? {
            ...project,
            use: { ...project.use, trace: ciFunctionalTrace },
            grepInvert: /@classic-scrollbars|@media-recorder|@local-only/,
          }
        : project.name === "chromium"
          ? {
              ...project,
              use: { ...project.use, trace: ciFunctionalTrace },
              grepInvert: /@classic-scrollbars|@local-only/,
            }
          : project,
  ),
});
