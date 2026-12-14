import { expect, it } from "vitest";
import { communityGitRepository, repoGitHost } from "./git";

// Same name boundaries as the native signer test and the relay: one optional `.git`
// is stripped before the 1–64 character name rule.
const base = `https://relay.test/git/${"a".repeat(64)}`;

it.each([
  "plugins",
  "plugins.git",
  "plugins.",
  "plugins..git",
  "n".repeat(64),
  `${"n".repeat(64)}.git`,
])("accepts repository name %s", (name) => {
  expect(communityGitRepository("https://relay.test", `${base}/${name}`)).toBe(
    `${base}/${name}`,
  );
});

it.each([
  ".hidden",
  "a..b",
  "a..b.git",
  ".git",
  "..git",
  "n".repeat(65),
  `${"n".repeat(65)}.git`,
])("rejects repository name %s", (name) => {
  expect(
    communityGitRepository("https://relay.test", `${base}/${name}`),
  ).toBeNull();
});

const snapshot = {
  head: null,
  commits: [],
  files: [],
  readme: null,
  file: null,
  diff: null,
};
const readBranch = (branch: unknown) =>
  repoGitHost(async () => Response.json({ ...snapshot, branch })).read(
    { owner: "a".repeat(64), dtag: "repo" },
    new AbortController().signal,
  );

it.each(["feat+x", "user@host", "ünïcode", "x".repeat(300)])(
  "keeps a snapshot whose default branch is %s",
  async (branch) => {
    await expect(readBranch(branch)).resolves.toMatchObject({ branch });
  },
);

it.each(["", "a\nb", "a\u007fb", 7])(
  "drops an unusable default branch %j without rejecting the snapshot",
  async (branch) => {
    await expect(readBranch(branch)).resolves.toMatchObject({ branch: null });
  },
);
