import { describe, expect, it } from "vitest";
import { codexTurns } from "../../bundled/codex/transcript";
import { wakeSection } from "../agent-harness/plugin-wake";
import {
  promptSections,
  type ToolItem,
  type TranscriptItem,
} from "./activity-transcript";
import {
  computeDiffSummary,
  describePromptOrigin,
  extractFailureSummary,
  previewText,
  summarizeEditedFiles,
  unwrapShellCommand,
} from "./transcript-presentation";

const tool = (patch: Partial<ToolItem> = {}): ToolItem => ({
  id: "t1",
  toolCallId: "t1",
  at: 1000,
  completedAt: 2500,
  type: "tool",
  title: "Run echo hi",
  kind: "execute",
  status: "completed",
  input: "{}",
  output: "",
  paths: [],
  diffs: [],
  truncated: false,
  ...patch,
});

describe("transcript-presentation", () => {
  it("unwraps single- and multi-line login shell wrappers and cd continuations", () => {
    expect(
      unwrapShellCommand(
        "zsh -lc 'cd /Users/dev/work/app && pnpm vitest run src/foo.test.ts'",
      ),
    ).toEqual({ command: "pnpm vitest run src/foo.test.ts", cwd: "app" });
    expect(
      unwrapShellCommand(
        "zsh -lc 'set -euo pipefail\ncd /Users/dev/work/app\npnpm test\necho done'",
      ),
    ).toEqual({ command: "pnpm test", cwd: "app" });
    expect(unwrapShellCommand("cd /repo &&\nnpm test")).toEqual({
      command: "npm test",
      cwd: "repo",
    });
    expect(unwrapShellCommand("cd /repo && \\\nnpm test")).toEqual({
      command: "npm test",
      cwd: "repo",
    });
  });

  it("flattens Markdown previews cleanly and extracts final exit codes and JS/Python errors", () => {
    expect(previewText("a * b * c")).toBe("a * b * c");
    expect(previewText("[".repeat(40_000), 120).length).toBeLessThanOrEqual(
      120,
    );

    expect(
      extractFailureSummary(
        tool({
          status: "failed",
          output:
            "Command exited with code 0\nExit code 2\nTypeError: cannot read property 'id' of undefined\n",
        }),
      ),
    ).toEqual({
      exitCode: 2,
      excerpt: "TypeError: cannot read property 'id' of undefined",
    });

    expect(
      extractFailureSummary(
        tool({
          status: "failed",
          output:
            'Traceback (most recent call last):\n  File "app.py", line 4, in <module>\nValueError: bad input\n',
        }),
      ).excerpt,
    ).toBe("ValueError: bad input");
  });

  it("parses snippet diffs without fabricated line numbers and multi-file Codex patches via parsePatch", () => {
    const snippet = computeDiffSummary(
      tool({
        kind: "edit",
        diffs: [
          {
            path: "/repo/src/outbox.ts",
            oldText: "a\nb\nc",
            newText: "a\nB1\nB2\nc",
          },
        ],
      }),
    );
    expect(snippet).toMatchObject({ added: 2, removed: 1 });
    expect(snippet.hunks[0]?.hasLineNumbers).toBe(false);
    expect(snippet.hunks[0]?.lines.every((l) => l.oldLine === undefined)).toBe(
      true,
    );

    const [mapped] = codexTurns(
      [
        {
          id: "t-codex",
          status: "completed",
          error: null,
          startedAt: 1,
          completedAt: 2,
          items: [
            {
              type: "fileChange",
              id: "fc",
              status: "completed",
              changes: [
                { path: "src/empty.ts", kind: { type: "add" }, diff: "" },
                {
                  path: "src/moved-from.ts",
                  kind: { type: "update", move_path: "src/moved-to.ts" },
                  diff: "Moved to: src/moved-to.ts\n",
                },
                {
                  path: "src/fix.patch",
                  kind: { type: "add" },
                  diff: "@@ -1 +1 @@\n-old\n+new\n",
                },
                {
                  path: "src/a.ts",
                  kind: { type: "update" },
                  diff: "@@ -1 +1 @@\n--- old comment\n+++ new comment\n",
                },
                {
                  path: "src/old.ts",
                  kind: { type: "update", move_path: "src/renamed.ts" },
                  diff: "@@ -1 +1 @@\n-x\n+y\n\nMoved to: src/renamed.ts\n",
                },
              ],
            },
          ],
        },
      ],
      { channelId: "c", root: "r" },
    );
    const editTool = mapped?.items[0];
    if (editTool?.type !== "tool") throw new Error("Expected Codex edit tool");
    expect(
      computeDiffSummary(editTool).hunks.map((h) => [
        h.path,
        h.isNew,
        h.added,
        h.removed,
      ]),
    ).toEqual([
      ["src/fix.patch", true, 3, 0],
      ["src/a.ts", false, 1, 1],
      ["src/renamed.ts", false, 1, 1],
    ]);

    expect(
      computeDiffSummary(
        tool({
          kind: "edit",
          paths: ["src/a.ts"],
          output: "Updated src/a.ts successfully.\n3 lines written.",
        }),
      ),
    ).toEqual({ added: 0, removed: 0, hunks: [] });
  });

  it("deduplicates edited-file pills across nested scripts and skips failed edits", () => {
    const items: TranscriptItem[] = [
      tool({
        id: "e1",
        kind: "edit",
        paths: ["/a/x.ts"],
        diffs: [{ path: "/a/x.ts", oldText: "1", newText: "2" }],
      }),
      tool({
        id: "script",
        title: "exec",
        children: [
          tool({
            id: "ne",
            kind: "edit",
            paths: ["/a/x.ts"],
            diffs: [{ path: "/a/x.ts", oldText: "a", newText: "b\nc" }],
          }),
        ],
      }),
      tool({
        id: "fe",
        kind: "edit",
        status: "failed",
        paths: ["/a/fail.ts"],
        diffs: [{ path: "/a/fail.ts", oldText: "a", newText: "b" }],
      }),
    ];
    expect(summarizeEditedFiles(items)).toEqual([
      { path: "/a/x.ts", file: "x.ts", added: 3, removed: 2 },
    ]);
  });

  it("extracts readable wake and handoff previews after Text: from real wakeSection output", () => {
    const check = (text: string, from?: { channel: string; root: string }) => {
      const body = wakeSection({
        type: "plugin",
        id: "w",
        channel: "ch-1",
        ...(from ? { from } : { plugin: "example.plugin" }),
        text,
        at: 1_700_000_000_000,
      });
      return describePromptOrigin({
        id: "p",
        at: 1,
        type: "prompt",
        text: body,
        sections: promptSections(body),
        steer: false,
      });
    };
    expect(check("Check the failing deploy job")).toEqual({
      kind: "wake",
      label: "Wake",
      preview: "Check the failing deploy job",
    });
    expect(
      check("Continue verifying PR #42", { channel: "ch-1", root: "r-1" }),
    ).toEqual({
      kind: "handoff",
      label: "Handoff",
      preview: "Continue verifying PR #42",
    });
  });
});
