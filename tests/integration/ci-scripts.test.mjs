import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { imageEngines } from "../../scripts/check-browser-image.mjs";

const read = (file) =>
  readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");

test("image verification rejects version/image mismatch and never silently omits an engine", () => {
  const version = JSON.parse(read("package.json")).devDependencies[
    "@playwright/test"
  ];
  const info = {
    driverVersion: version,
    dockerImageName: `mcr.microsoft.com/playwright:v${version}-noble`,
  };
  assert.deepEqual(imageEngines(info, version, "all"), ["chromium", "webkit"]);
  for (const engine of ["chromium", "webkit"])
    assert.deepEqual(imageEngines(info, version, engine), [engine]);
  for (const engine of [
    "",
    "firefox",
    "chromium webkit",
    "chromium;echo unexpected",
  ])
    assert.throws(() => imageEngines(info, version, engine));
  for (const bad of [
    {},
    { ...info, driverVersion: "0.0.0" },
    { ...info, dockerImageName: "untrusted/image" },
  ])
    assert.throws(() => imageEngines(bad, version, "all"));
});

test("tool fetch retry ends stalled tries, retries failures and keeps the last status", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "buzz-ci-retry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Each call of the fake fetch acts out the next line of its plan. A stall
  // leaves a grandchild holding the output pipes, as Hermit's download would.
  const fetch = join(dir, "fetch");
  writeFileSync(
    fetch,
    `#!/bin/bash
n=$(( $(cat "$DIR/count" 2>/dev/null || echo 0) + 1 ))
echo "$n" > "$DIR/count"
case "$(sed -n "\${n}p" "$DIR/plan")" in
  ok) echo fetched ;;
  fail) exit 101 ;;
  stall) sleep 60 & wait ;;
  deaf) trap '' TERM; sleep 60 & wait ;;
  orphan) (trap '' TERM; exec sleep 60) & wait ;;
esac
`,
    { mode: 0o755 },
  );
  const run = (plan, ...args) => {
    writeFileSync(join(dir, "plan"), `${plan.join("\n")}\n`);
    rmSync(join(dir, "count"), { force: true });
    // spawnSync returns only once every holder of its pipes has exited, so a
    // stalled try's grandchild that outlived its deadline would time it out.
    const result = spawnSync(
      "bash",
      [
        fileURLToPath(new URL("../../scripts/ci-retry.sh", import.meta.url)),
        ...args,
      ],
      { env: { ...process.env, DIR: dir }, encoding: "utf8", timeout: 30_000 },
    );
    assert.equal(result.error, undefined);
    let calls = 0;
    try {
      calls = Number(readFileSync(join(dir, "count"), "utf8"));
    } catch {}
    const warnings = result.stdout.match(/^::warning::.*$/gm) ?? [];
    return { ...result, calls, warnings };
  };

  const recovered = run(["fail", "stall", "ok"], "3", "1", fetch);
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(recovered.calls, 3);
  assert.match(recovered.stdout, /^fetched$/m);
  assert.match(recovered.stderr, /did not finish within 1 s/);
  assert.deepEqual(recovered.warnings, [
    `::warning::${fetch} failed with exit 101; starting try 2 of 3`,
    `::warning::${fetch} failed with exit 124; starting try 3 of 3`,
  ]);

  const first = run(["ok", "fail"], "3", "1", fetch);
  assert.equal(first.status, 0);
  assert.equal(first.calls, 1);
  assert.deepEqual(first.warnings, []);

  const exhausted = run(["fail", "fail", "fail", "ok"], "3", "1", fetch);
  assert.equal(exhausted.status, 101);
  assert.equal(exhausted.calls, 3);
  assert.equal(exhausted.warnings.length, 2);

  // A try that ignores TERM is killed after the grace period.
  const deaf = run(["deaf"], "1", "1", fetch);
  assert.equal(deaf.status, 124);
  assert.equal(deaf.calls, 1);
  // A grandchild that ignores TERM is killed once the command exits on it.
  const orphan = run(["orphan"], "1", "1", fetch);
  assert.equal(orphan.status, 124);
  assert.equal(orphan.calls, 1);

  for (const args of [[], ["3", "1"], ["0", "1", fetch], ["3", "1s", fetch]]) {
    const usage = run(["ok"], ...args);
    assert.equal(usage.status, 2);
    assert.equal(usage.calls, 0);
  }
});
