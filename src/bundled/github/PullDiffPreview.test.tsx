// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import { diffFileHash } from "./pull-diff-link";
import { diffCardSizes, PullDiffRailCard } from "./PullDiffPreview";
import type { PullRead, PullStates } from "./pull-states";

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
  vi.restoreAllMocks();
});

const patch = `diff --git a/src/example.ts b/src/example.ts
index 1111111..2222222 100644
--- a/src/example.ts
+++ b/src/example.ts
@@ -1,3 +1,4 @@
 const a = 1;
-const b = 2;
+const b = 3;
+const c = 4;
 const d = 5;
`;

function fakeStates({
  read,
  diff,
}: {
  read: () => Promise<PullRead>;
  diff?: () => Promise<string>;
}) {
  let drops = 0;
  const listeners = new Set<() => void>();
  return {
    watch: vi.fn((_url: string, listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }),
    observe: () => () => {},
    get: () => undefined,
    readAt: () => undefined,
    read: vi.fn(read),
    diff: vi.fn(diff ?? (async () => patch)),
    diffDrops: () => drops,
    drop() {
      drops += 1;
      for (const listener of listeners) listener();
    },
  } satisfies PullStates & { drop(): void };
}

const checklistDetails: PullRead = {
  readAt: Date.now(),
  state: {
    state: "open",
    details: {
      signedIn: true,
      details: {
        title: "Example PR",
        state: "open",
        author: "octocat",
        body: "",
        facts: [],
      },
      checklist: {
        id: "PR_1",
        state: "open",
        authored: false,
        base: "base-sha",
        head: "head-sha",
        size: { files: 1, additions: 2, deletions: 1 },
        commits: 1,
        reviews: "none",
        checks: "success",
        conflicts: false,
        canMerge: true,
        canApprove: true,
      } as never,
    },
  },
};

it("prefers small cards for 1–3 same-side lines and large otherwise", () => {
  const hash = "a".repeat(64);
  const base = "https://github.com/block/buzz-app/pull/5666/files";
  expect(diffCardSizes(`${base}#diff-${hash}R10`).prefer).toBe("small");
  expect(diffCardSizes(`${base}#diff-${hash}R10-R12`).prefer).toBe("small");
  expect(diffCardSizes(`${base}#diff-${hash}R10-R13`).prefer).toBe("large");
  expect(diffCardSizes(`${base}#diff-${hash}L10-R11`).prefer).toBe("large");
});

it("renders sliced diff lines in the rail card, reports found, and opens the panel on click", async () => {
  const fileHash = await diffFileHash("src/example.ts");
  const url = `https://github.com/block/buzz-app/pull/5666/files#diff-${fileHash}R2-R3`;
  const states = fakeStates({ read: async () => checklistDetails });
  const report = vi.fn();
  const open = vi.fn(() => true);
  const dismiss = vi.fn(async () => {});

  const { container } = render(
    <ToastProvider>
      <PullDiffRailCard
        url={url}
        messageId="m1"
        size="large"
        open={open}
        dismiss={dismiss}
        report={report}
        states={states}
      />
    </ToastProvider>,
  );

  expect(report).toHaveBeenCalledWith("loading");
  await waitFor(() => expect(report).toHaveBeenLastCalledWith("found"));
  expect(screen.getByText("example.ts:2–3")).toBeInTheDocument();
  expect(screen.getByText("block/buzz-app#5666")).toBeInTheDocument();
  await waitFor(() =>
    expect(container.querySelector("diffs-container")).not.toBeNull(),
  );
  const shadowText =
    container.querySelector("diffs-container")?.shadowRoot?.textContent ?? "";
  expect(shadowText).toContain("const b = 3;");
  expect(shadowText).toContain("const c = 4;");
  expect(shadowText).not.toContain("const d = 5;");

  fireEvent.click(screen.getByRole("link"));
  expect(open).toHaveBeenCalledOnce();

  fireEvent.click(screen.getByRole("button", { name: "Remove preview" }));
  expect(dismiss).toHaveBeenCalledOnce();
});

it("reports empty when gh is unavailable (no checklist) or the file/lines are missing", async () => {
  const fileHash = await diffFileHash("src/example.ts");
  const url = `https://github.com/block/buzz-app/pull/5666/files#diff-${fileHash}R2-R3`;
  const report = vi.fn();
  const publicOnly = fakeStates({
    read: async () => ({
      readAt: Date.now(),
      state: {
        state: "open",
        details: {
          signedIn: false,
          details: {
            title: "Public PR",
            state: "open",
            author: "octocat",
            body: "",
            facts: [],
          },
        },
      },
    }),
  });

  render(
    <ToastProvider>
      <PullDiffRailCard
        url={url}
        messageId="m1"
        size="large"
        open={() => true}
        report={report}
        states={publicOnly}
      />
    </ToastProvider>,
  );
  await waitFor(() => expect(report).toHaveBeenLastCalledWith("empty"));
  expect(screen.queryByRole("link")).toBeNull();
  cleanup();

  const missingReport = vi.fn();
  const missingHash = await diffFileHash("src/removed.ts");
  render(
    <ToastProvider>
      <PullDiffRailCard
        url={`https://github.com/block/buzz-app/pull/5666/files#diff-${missingHash}R1`}
        messageId="m2"
        size="small"
        open={() => true}
        report={missingReport}
        states={fakeStates({ read: async () => checklistDetails })}
      />
    </ToastProvider>,
  );
  await waitFor(() => expect(missingReport).toHaveBeenLastCalledWith("empty"));
});

it("drops the shown diff when diffDrops increments and re-reading fails", async () => {
  const fileHash = await diffFileHash("src/example.ts");
  const url = `https://github.com/block/buzz-app/pull/5666/files#diff-${fileHash}R2-R3`;
  let fail = false;
  const states = fakeStates({
    read: async () => {
      if (fail) throw new Error("signed out");
      return checklistDetails;
    },
  });
  const report = vi.fn();

  render(
    <ToastProvider>
      <PullDiffRailCard
        url={url}
        messageId="m1"
        size="large"
        open={() => true}
        report={report}
        states={states}
      />
    </ToastProvider>,
  );
  await waitFor(() => expect(report).toHaveBeenLastCalledWith("found"));
  fail = true;
  act(() => states.drop());
  await waitFor(() => expect(report).toHaveBeenLastCalledWith("empty"));
  expect(screen.queryByRole("link")).toBeNull();
});
