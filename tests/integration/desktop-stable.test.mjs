import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const sha = "a".repeat(40);
const temp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "desktop-stable-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
// gh's --jq on a fixture response: the last argument is the filter.
const jq = (json) =>
  `jq -r "\${@: -1}" <<< ${JSON.stringify(JSON.stringify(json)).replace(/\$/g, "\\$")}`;

// A fake gh answers from environment variables and logs every call.
function fakeGh(dir, script) {
  mkdirSync(join(dir, "bin"), { recursive: true });
  writeFileSync(join(dir, "bin", "gh"), `#!/bin/bash\n${script}`, {
    mode: 0o755,
  });
}

function run(dir, command, env = {}) {
  const result = spawnSync("bash", ["-c", command], {
    cwd: root,
    env: {
      ...process.env,
      PATH: `${join(dir, "bin")}:${process.env.PATH}`,
      DIR: dir,
      GH_REPO: "block/buzz-app",
      ...env,
    },
    encoding: "utf8",
    timeout: 10_000,
  });
  let calls = [];
  try {
    calls = readFileSync(join(dir, "calls"), "utf8").trim().split("\n");
  } catch {}
  return { ...result, calls };
}

test("feed promotion serves each version only on its own feed and release type", (t) => {
  const promote = (feed, version, prerelease = false, draft = false) => {
    const dir = temp(t);
    // Stops after the release-type check: later steps are preview-feed.test.mjs's.
    fakeGh(
      dir,
      `echo "$1 $2 $3" >> "$DIR/calls"
[ "$1 $2" = "release view" ] && { ${jq({ isDraft: draft, isPrerelease: prerelease })}; exit 0; }
exit 1
`,
    );
    return run(dir, `scripts/promote-updater-feed.sh ${feed} ${version}`, {
      RUNNER_TEMP: dir,
      GITHUB_SHA: sha,
    });
  };
  const view = (version) => `release view v${version}`;
  // Betas and previews are refused before any release is read.
  for (const [feed, version] of [
    ["stable-feed", "1.0.0-beta.1"],
    ["stable-feed", "1.0.0-preview.2"],
    ["preview-feed", "1.0.0"],
    ["preview-feed", "1.0.0-beta.1"],
    ["latest", "1.0.0"],
  ]) {
    const result = promote(feed, version);
    assert.notEqual(result.status, 0, `${feed} ${version}`);
    assert.deepEqual(result.calls, [], `${feed} ${version}`);
  }
  // Stable feeds serve full releases; preview feeds serve prereleases. Neither
  // serves a draft a failed publication left: its asset URLs 404 publicly.
  for (const [feed, version, prerelease, draft] of [
    ["stable-feed", "1.0.0", true, false],
    ["preview-feed", "1.0.0-preview.2", false, false],
    ["stable-feed", "1.0.0", false, true],
    ["preview-feed", "1.0.0-preview.2", true, true],
  ]) {
    const result = promote(feed, version, prerelease, draft);
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.calls, [view(version)]);
  }
  for (const [feed, version, prerelease] of [
    ["stable-feed", "1.0.0", false],
    ["preview-feed", "1.0.0-preview.2", true],
  ]) {
    const result = promote(feed, version, prerelease);
    // The type check passed, so the next call is the first asset download.
    assert.equal(result.calls[0], view(version));
    assert.match(result.calls[1], new RegExp(`^release download v${version}$`));
  }
});

test("feed promotion marks the release only when its tag contains calendar timers", (t) => {
  const timers = "50e5d47032569d481bbfdf96ab8f12f6a5485693";
  const promote = (mergeBase) => {
    const dir = temp(t);
    mkdirSync(join(dir, "Buzz.app/Contents/MacOS"), { recursive: true });
    writeFileSync(join(dir, "Buzz.app/Contents/MacOS/Buzz"), "binary");
    spawnSync("tar", ["-czf", join(dir, "app.tar.gz"), "-C", dir, "Buzz.app"]);
    // A fake node records the manifest calls instead of verifying signatures.
    fakeGh(
      dir,
      `echo "$*" >> "$DIR/calls"
case "$1 $2" in
  "release view") [ "$3" = "v1.0.14" ] && { ${jq({ isDraft: false, isPrerelease: false })}; exit 0; }; exit 1 ;;
  "release download")
    for asset in "$5" "$7"; do
      case "$asset" in *.app.tar.gz) cp "$DIR/app.tar.gz" "$9/$asset" ;; *) echo x > "$9/$asset" ;; esac
    done ;;
  "api repos/block/buzz-app/compare/${timers}...refs/tags/v1.0.14?per_page=1")
    [ -n "$MERGE_BASE" ] || exit 1; echo "$MERGE_BASE" ;;
  *) exit 1 ;;
esac
`,
    );
    writeFileSync(
      join(dir, "bin", "node"),
      `#!/bin/bash\necho "node $2 $3 $4" >> "$DIR/calls"\n[ "$2" = verify ] && exit 1\nexit 0\n`,
      { mode: 0o755 },
    );
    return run(dir, "scripts/promote-updater-feed.sh stable-feed 1.0.14", {
      RUNNER_TEMP: dir,
      GITHUB_SHA: sha,
      MERGE_BASE: mergeBase,
    });
  };
  const manifestCalls = ({ calls }) =>
    calls.filter((c) => c.startsWith("node"));
  assert.deepEqual(manifestCalls(promote(timers)), [
    "node generate 1.0.14 true",
    "node verify 1.0.14 true",
  ]);
  assert.deepEqual(manifestCalls(promote("b".repeat(40))), [
    "node generate 1.0.14 false",
    "node verify 1.0.14 false",
  ]);
  // A failed or malformed comparison stops before any manifest is written.
  for (const mergeBase of ["", "not-a-sha"]) {
    const result = promote(mergeBase);
    assert.notEqual(result.status, 0);
    assert.match(result.calls.at(-1), /^api repos\/block\/buzz-app\/compare/);
    assert.deepEqual(manifestCalls(result), []);
  }
});
