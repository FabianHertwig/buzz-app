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

// Every suite runs as shipped builds do, with BUZZ_BUILD_SEND_QUEUE unset.
// These send messages, edits or deletes, so they run a second time with the
// send queue on, until the journal stops sending them. `sendQueue` in
// src/features/relay/testing.ts tells a test which run it is in.
const sendQueueSuites = [
  "src/features/messages/MessageEdit.integration.test.tsx",
  "src/features/messages/MessageManagement.test.tsx",
  "src/features/messages/follow-up-queue.test.ts",
  "src/features/messages/use-message-selection.test.tsx",
  "src/features/relay/channel-activity-session.test.ts",
  "src/features/relay/direct-messages.test.ts",
  "src/features/relay/membership-outbox.test.ts",
  "src/features/relay/mentions-live.test.ts",
  "src/features/relay/mentions.test.ts",
  "src/features/relay/native.test.ts",
  "src/features/relay/outbox-receipts.test.ts",
  "src/features/relay/outbox-recovery.test.ts",
  "src/features/relay/outbox.test.ts",
  "src/features/relay/send-to-channel.test.ts",
  "src/features/relay/solo-admins.integration.test.ts",
  "src/features/relay/store-membership-authority.test.ts",
  "src/features/relay/traffic.integration.test.ts",
  "src/features/relay/typing.integration.test.ts",
];
const sendQueueOn = { VITE_BUZZ_SEND_QUEUE: "1" };
const inDom = (file: string) =>
  file.endsWith(".tsx") && !forksOnlyTsx.includes(file);
const dom = {
  pool: "vmThreads",
  environment: "jsdom",
  setupFiles: ["./tests/vitest-vm-setup.mjs"],
} as const;
const node = { pool: "forks", environment: "node" } as const;

export default defineConfig({
  define: {
    "import.meta.env.VITE_BUZZ_COMMUNITY_ALIASES":
      JSON.stringify(fixtureAliases),
  },
  test: {
    maxWorkers,
    projects: [
      {
        test: {
          ...dom,
          name: "dom",
          include: [
            "src/**/*.test.tsx",
            "tests/fixtures/design-system/**/*.test.tsx",
          ],
          exclude: [...baseExclude, ...forksOnlyTsx],
        },
      },
      {
        test: {
          ...node,
          name: "node",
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
      {
        test: {
          ...dom,
          name: "dom-send-queue",
          env: sendQueueOn,
          include: sendQueueSuites.filter(inDom),
          exclude: baseExclude,
        },
      },
      {
        test: {
          ...node,
          name: "node-send-queue",
          env: sendQueueOn,
          include: sendQueueSuites.filter((file) => !inDom(file)),
          exclude: baseExclude,
        },
      },
    ],
  },
});
