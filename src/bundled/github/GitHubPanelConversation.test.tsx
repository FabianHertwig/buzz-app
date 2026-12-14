// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import type { GitHubCli } from "./gh";
import { GitHubPanel } from "./index";
import { createPanelMemory } from "./panel-memory";

// The panel with its real conversation; GitHubPanel.test.tsx counts the
// store's reads without it.

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const target = "https://github.com/block/private/pull/9";
const store = () => ({
  r0: {
    squashMergeAllowed: true,
    pullRequest: {
      id: "PR_9",
      title: "Private change",
      state: "OPEN",
      isDraft: false,
      body: "Why it changes",
      author: { login: "baxen" },
      baseRefName: "main",
      headRefName: "fix",
      headRefOid: "abc123",
      additions: 3,
      deletions: 1,
      changedFiles: 2,
      mergeStateStatus: "CLEAN",
      reviewDecision: "REVIEW_REQUIRED",
      reviewRequests: { nodes: [] },
      latestOpinionatedReviews: { nodes: [] },
      reviewThreads: { nodes: [] },
      commits: { nodes: [] },
    },
  },
});
const timeline = () => ({
  repository: {
    isArchived: false,
    pullRequest: {
      locked: false,
      timelineItems: {
        pageInfo: { hasPreviousPage: false, startCursor: null },
        nodes: [
          {
            __typename: "IssueComment",
            id: "c1",
            body: "First thoughts",
            author: { login: "wes" },
          },
        ],
      },
    },
  },
});

function signedIn() {
  const gh = vi.fn(async (query: string) => {
    if (query.startsWith("mutation")) return {};
    return query.includes("timelineItems") ? timeline() : store();
  });
  const reads = () =>
    gh.mock.calls.filter(([query]) => query.includes("timelineItems")).length;
  return { gh, reads };
}

it("shows the description and conversation, and reads the conversation again after a review", async () => {
  const user = userEvent.setup();
  const { gh, reads } = signedIn();
  render(
    <GitHubPanel
      target={target}
      close={() => {}}
      gh={gh as unknown as GitHubCli}
    />,
    { wrapper: ToastProvider },
  );
  expect(await screen.findByText("Why it changes")).toBeInTheDocument();
  const conversation = screen.getByRole("region", { name: "Conversation" });
  expect(
    await within(conversation).findByText("First thoughts"),
  ).toBeInTheDocument();
  expect(reads()).toBe(1);
  await user.click(screen.getByRole("button", { name: "Submit review" }));
  const popup = await screen.findByRole("dialog", { name: "Submit review" });
  await user.click(within(popup).getByRole("radio", { name: /^Approve/ }));
  await user.click(
    within(popup).getByRole("button", { name: "Submit review" }),
  );
  await waitFor(() => expect(reads()).toBe(2));
});

it("keeps the conversation across Summary and Changes without reading it again", async () => {
  const user = userEvent.setup();
  const { gh, reads } = signedIn();
  render(
    <GitHubPanel
      target={target}
      close={() => {}}
      gh={gh as unknown as GitHubCli}
      diff={async () => ""}
    />,
    { wrapper: ToastProvider },
  );
  expect(await screen.findByText("First thoughts")).toBeInTheDocument();
  await user.click(screen.getByRole("tab", { name: /^Changes/ }));
  expect(screen.queryByText("First thoughts")).not.toBeVisible();
  await user.click(screen.getByRole("tab", { name: "Summary" }));
  expect(screen.getByText("First thoughts")).toBeVisible();
  expect(reads()).toBe(1);
});

it("points to GitHub for the conversation without a gh sign-in", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            title: "Public change",
            state: "open",
            body: "Text",
          }),
        ),
    ),
  );
  render(
    <GitHubPanel
      target="https://github.com/example/project/pull/1"
      close={() => {}}
    />,
  );
  await screen.findByRole("heading", { name: "Public change #1" });
  expect(
    screen.getByText(/This conversation isn't shown here\./),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("link", { name: "Open it on GitHub" }),
  ).toHaveAttribute("href", "https://github.com/example/project/pull/1");
  expect(
    screen.queryByRole("region", { name: "Conversation" }),
  ).not.toBeInTheDocument();
});

it.each([
  ["with a diff, waits for Summary", true],
  ["without a diff, shows Summary and loads", false],
])("opens on a remembered Changes view %s", async (_name, withDiff) => {
  const user = userEvent.setup();
  const { gh, reads } = signedIn();
  const memory = createPanelMemory();
  memory.setView(target, "changes");
  render(
    <GitHubPanel
      target={target}
      close={() => {}}
      gh={gh as unknown as GitHubCli}
      memory={memory}
      {...(withDiff && { diff: async () => "" })}
    />,
    { wrapper: ToastProvider },
  );
  if (!withDiff) {
    expect(await screen.findByText("First thoughts")).toBeInTheDocument();
    return;
  }
  await screen.findByRole("tab", { name: /^Changes/, selected: true });
  await waitFor(() => expect(gh).toHaveBeenCalled());
  expect(reads()).toBe(0);
  await user.click(screen.getByRole("tab", { name: "Summary" }));
  expect(await screen.findByText("First thoughts")).toBeInTheDocument();
  expect(reads()).toBe(1);
});
