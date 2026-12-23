import { defineConfig } from "@playwright/test";
import config from "./playwright.config.mjs";

// Linux WebKit is built without MediaRecorder. Those cases run with the local
// config in the required macOS job; Chromium still records on Linux.
// The documented @local-webkit measurements remain local-only.
// Keep DOM snapshots, logs, and failure screenshots on functional CI journeys,
// but skip the action-by-action trace screenshot filmstrip across passing tests.
const ciFunctionalTrace = { mode: "retain-on-failure", screenshots: false };

// Only these two specs execute the compiled native fixture binaries
// (fixture-bridge / buzzodz). Separating them in CI lets the 29 sharded
// browser jobs start as soon as prebuilt JS bundles finish, without waiting
// for or downloading the Rust browser_fixture artifact.
const nativeFixtureFiles = [
  "conversation.spec.mjs",
  "plugin-cli-reload.spec.mjs",
];

const webkitGrepInvert = /@classic-scrollbars|@media-recorder|@local-only/;
const chromiumGrepInvert = /@classic-scrollbars|@local-only/;

const baseProjects = config.projects.map((project) =>
  project.name === "webkit-measurements"
    ? { ...project, grepInvert: /@local-webkit/ }
    : project.name === "webkit"
      ? {
          ...project,
          use: { ...project.use, trace: ciFunctionalTrace },
          testIgnore: [...(project.testIgnore ?? []), ...nativeFixtureFiles],
          grepInvert: webkitGrepInvert,
        }
      : project.name === "chromium"
        ? {
            ...project,
            use: { ...project.use, trace: ciFunctionalTrace },
            testIgnore: [...(project.testIgnore ?? []), ...nativeFixtureFiles],
            grepInvert: chromiumGrepInvert,
          }
        : project,
);

const nativeFixtureProjects = ["chromium", "webkit"].map((browserName) => ({
  name: `${browserName}-native-fixture`,
  use: { browserName, trace: ciFunctionalTrace },
  testMatch: nativeFixtureFiles,
  grepInvert: browserName === "webkit" ? webkitGrepInvert : chromiumGrepInvert,
  dependencies: ["webkit-measurements"],
}));

export default defineConfig({
  ...config,
  // Only the eight-core functional CI jobs opt into extra workers.
  workers: Number(process.env.BUZZ_BROWSER_WORKERS || config.workers),
  projects: [...baseProjects, ...nativeFixtureProjects],
});
