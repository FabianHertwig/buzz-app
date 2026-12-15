import { configDefaults, defineConfig } from "vitest/config";
import { fixtureAliases } from "./tests/relay-config.ts";
const workerLimit = process.env.BUZZ_TEST_WORKERS;
const maxWorkers = workerLimit === undefined ? undefined : Number(workerLimit);
if (
  maxWorkers !== undefined &&
  (!Number.isSafeInteger(maxWorkers) || maxWorkers < 1)
) {
  throw new Error("BUZZ_TEST_WORKERS must be a positive integer");
}
// The app formats dates and lists in the host's default locale, and tests
// assert en-US text. Workers read that default from the environment once, at
// startup, so pin it before they fork. C.UTF-8 resolves to en-US like CI's.
process.env.LC_ALL = "C.UTF-8";

// Files whose tests redefine non-configurable jsdom globals (window/location)
// or depend on outer-realm Error/AbortSignal instanceof checks incompatible
// with Node's vmThreads context. Keep them on the isolated forks project.
const forksOnlyTsx = [
  "src/app/navigation.test.tsx",
  "src/app/shortcuts.test.tsx",
  "src/app/surface-reload.test.tsx",
  "src/bundled/agents/AgentEnvironment.test.tsx",
  "src/bundled/channels/useChannelLabels.test.tsx",
  "src/bundled/claude-code/tabs.test.tsx",
  "src/bundled/inbox/InboxPage.test.tsx",
  "src/features/messages/MessageManagement.test.tsx",
  "src/features/messages/MessageReactions.test.tsx",
  "src/features/messages/use-reaction-name.test.tsx",
  "src/features/solo/ConvertToChannel.test.tsx",
  "src/shared/design-system/ui/Toast.test.tsx",
];

// flake-check.test.mjs writes a suite here with a test that fails if it
// runs, and opts in for its own runs. A copy that an interrupted run
// leaves behind stays out of every other run.
const baseExclude = process.env.BUZZ_FLAKE_CHECK_FIXTURE
  ? configDefaults.exclude
  : [
      ...configDefaults.exclude,
      "tests/fixtures/design-system/flake-selection-*/**",
    ];

export default defineConfig({
  define: {
    "import.meta.env.VITE_BUZZ_COMMUNITY_ALIASES":
      JSON.stringify(fixtureAliases),
    // Tests cover the send queue; a test of the journal alone turns it off.
    "import.meta.env.VITE_BUZZ_SEND_QUEUE": JSON.stringify("1"),
  },
  test: {
    maxWorkers,
    projects: [
      {
        test: {
          name: "dom",
          pool: "vmThreads",
          environment: "jsdom",
          setupFiles: ["./tests/vitest-vm-setup.mjs"],
          include: [
            "src/**/*.test.tsx",
            "tests/fixtures/design-system/**/*.test.tsx",
          ],
          exclude: [...baseExclude, ...forksOnlyTsx],
        },
      },
      {
        test: {
          name: "node",
          pool: "forks",
          environment: "node",
          include: [
            "src/**/*.test.{ts,mjs}",
            "browser-host/**/*.test.mjs",
            "scripts/**/*.test.{ts,mjs}",
            "tests/browser/perf/**/*.test.mjs",
            "tests/browser/*.test.ts",
            "tests/fixtures/design-system/**/*.test.ts",
            ...forksOnlyTsx,
          ],
          exclude: baseExclude,
        },
      },
    ],
  },
});
