import { expect, it } from "vitest";
import {
  diffFileHash,
  findDiffFilePatch,
  formatDiffLines,
  parsePullDiffLink,
  sliceDiffPatch,
} from "./pull-diff-link";

const hash = "a".repeat(64);
const base = "https://github.com/block/buzz-app/pull/5437/files";

it("parses PR diff file and line links", () => {
  expect(parsePullDiffLink(`${base}#diff-${hash.toUpperCase()}`)).toEqual({
    reference: {
      url: "https://github.com/block/buzz-app/pull/5437",
      repository: "block/buzz-app",
      kind: "pull",
      label: "#5437",
    },
    fileHash: hash,
  });

  const single = parsePullDiffLink(`${base}#diff-${hash}R12`);
  expect(single?.lines).toEqual({
    start: { side: "R", line: 12 },
    end: { side: "R", line: 12 },
  });
  expect(single?.lines && formatDiffLines(single.lines)).toBe("line 12");

  const range = parsePullDiffLink(`${base}?w=1#diff-${hash}L30-L12`);
  expect(range?.lines).toEqual({
    start: { side: "L", line: 12 },
    end: { side: "L", line: 30 },
  });
  expect(range?.lines && formatDiffLines(range.lines)).toBe("lines 12–30");

  const cross = parsePullDiffLink(
    `https://github.com/block/buzz-app/pull/5437/changes#diff-${hash}L10-R20`,
  );
  expect(cross?.lines).toEqual({
    start: { side: "L", line: 10 },
    end: { side: "R", line: 20 },
  });
  expect(cross?.lines && formatDiffLines(cross.lines)).toBe("lines 10–20");

  const reversedCross = parsePullDiffLink(
    `https://github.com/block/buzz-app/pull/5437/changes#diff-${hash}R20-L10`,
  );
  expect(reversedCross?.lines && formatDiffLines(reversedCross.lines)).toBe(
    "lines 10–20",
  );
});

it.each([
  `${base}`,
  `${base}#diff-0123abcd`,
  `${base}#diff-${hash}R0`,
  `${base}#diff-${hash}R2147483648`,
  `${base}#diff-${hash}X12`,
  `${base}#r4240253516`,
  `${base}/abcdef1..0123456#diff-${hash}`,
])("rejects %s", (url) => {
  expect(parsePullDiffLink(url)).toBeUndefined();
});

it("hashes file paths with lowercase SHA-256 matching GitHub diff anchors", async () => {
  expect(await diffFileHash("README.md")).toBe(
    "b335630551682c19a781afebcf4d07bf978fb1f8ac04c6bf87428ed5106870f5",
  );
});

const samplePatch = `diff --git a/src/app.ts b/src/app.ts
index 1111111..2222222 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -10,4 +10,5 @@
 const keep = 1;
-const removed = 2;
+const addedA = 3;
+const addedB = 4;
 const tail = 5;
 const end = 6;
`;

it("slices a single-hunk diff patch for pure additions, deletions, ranges, and maxLines cap", () => {
  const added = sliceDiffPatch(
    samplePatch,
    "src/app.ts",
    { start: { side: "R", line: 11 }, end: { side: "R", line: 12 } },
    9,
  );
  expect(added?.lineCount).toBe(2);
  expect(added?.patch).toContain(
    "@@ -0,0 +11,2 @@\n+const addedA = 3;\n+const addedB = 4;\n",
  );

  const deleted = sliceDiffPatch(
    samplePatch,
    "src/app.ts",
    { start: { side: "L", line: 11 }, end: { side: "L", line: 11 } },
    9,
  );
  expect(deleted?.lineCount).toBe(1);
  expect(deleted?.patch).toContain("@@ -11,1 +0,0 @@\n-const removed = 2;\n");

  const capped = sliceDiffPatch(
    samplePatch,
    "src/app.ts",
    { start: { side: "R", line: 10 }, end: { side: "R", line: 14 } },
    3,
  );
  expect(capped?.lineCount).toBe(3);
  expect(capped?.patch).toContain(
    "@@ -10,2 +10,2 @@\n const keep = 1;\n-const removed = 2;\n+const addedA = 3;\n",
  );

  // Reversed cross-side range still slices between the two rows.
  const cross = sliceDiffPatch(
    samplePatch,
    "src/app.ts",
    { start: { side: "R", line: 12 }, end: { side: "L", line: 11 } },
    9,
  );
  expect(cross?.lineCount).toBe(3);

  // Missing line or binary patch returns undefined.
  expect(
    sliceDiffPatch(
      samplePatch,
      "src/app.ts",
      { start: { side: "R", line: 99 }, end: { side: "R", line: 99 } },
      9,
    ),
  ).toBeUndefined();
  expect(
    sliceDiffPatch(
      "diff --git a/a.png b/a.png\nBinary files a/a.png and b/a.png differ\n",
      "a.png",
      { start: { side: "R", line: 1 }, end: { side: "R", line: 1 } },
      9,
    ),
  ).toBeUndefined();
});

it("finds the matching file patch by hash and prefers the later entry for R-side duplicates", async () => {
  const fileHash = await diffFileHash("link.txt");
  const parts = [
    { path: "link.txt", patch: "first" },
    { path: "link.txt", patch: "second" },
  ];
  expect((await findDiffFilePatch(parts, fileHash, "L"))?.patch).toBe("first");
  expect((await findDiffFilePatch(parts, fileHash, "R"))?.patch).toBe("second");
  expect(
    await findDiffFilePatch(parts, await diffFileHash("other.txt"), "R"),
  ).toBeUndefined();
});
