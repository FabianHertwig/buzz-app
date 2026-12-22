import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const version = "1.0.2-preview.42";

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), "desktop-release-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("candidate version accepts valid preview and release versions and rejects invalid ones", (t) => {
  const generate = (release, preview = version) => {
    const dir = temp(t);
    const env = {
      ...process.env,
      RUNNER_TEMP: dir,
      GITHUB_ENV: join(dir, "env"),
      GITHUB_OUTPUT: join(dir, "outputs"),
      BUZZ_UPDATER_PUBLIC_KEY: "fixture-key",
      BUZZ_UPDATER_ENDPOINT: "https://example.com/feed",
      RELEASE_VERSION: release,
      PREVIEW_VERSION: preview,
    };
    const result = spawnSync(
      process.execPath,
      ["scripts/candidate-version.mjs"],
      { cwd: root, env, encoding: "utf8" },
    );
    if (result.status !== 0) return undefined;
    const config = JSON.parse(
      readFileSync(join(dir, "candidate.json"), "utf8"),
    );
    assert.equal(config.bundle.createUpdaterArtifacts, false);
    assert.deepEqual(config.plugins.updater, {
      pubkey: "fixture-key",
      endpoints: ["https://example.com/feed"],
    });
    assert.equal(
      readFileSync(env.GITHUB_ENV, "utf8"),
      `VERSION=${config.version}\n`,
    );
    assert.equal(
      readFileSync(env.GITHUB_OUTPUT, "utf8"),
      `version=${config.version}\n`,
    );
    return config.version;
  };
  assert.equal(generate(""), version);
  // Previews never fall back to tauri.conf.json.
  for (const invalid of [
    "",
    "1.0.2",
    "1.0.2-preview.0",
    "1.0.2-preview.4.1",
    "1.0.2-beta.1",
  ])
    assert.equal(generate("", invalid), undefined, invalid);
  assert.equal(generate("1.0.0"), "1.0.0");
  assert.equal(generate("1.2.3-beta.4"), "1.2.3-beta.4");
  for (const invalid of [
    "1.0",
    "01.0.0",
    "1.0.0-beta.0",
    "1.0.0-rc.1",
    "1.0.0-preview.1",
    "v1.0.0",
  ])
    assert.equal(generate(invalid), undefined, invalid);
});

test("Secure Enclave entitlements extend the plain ones, and the provisioning profile is embedded only when supplied", (t) => {
  const plain = readFileSync(
    join(root, "src-tauri/entitlements.plist"),
    "utf8",
  );
  const restricted = readFileSync(
    join(root, "src-tauri/entitlements.secure-enclave.plist"),
    "utf8",
  );
  const keys = (plist) =>
    [...plist.matchAll(/<key>([^<]+)<\/key>/g)].map((m) => m[1]);
  assert.deepEqual(keys(plain), [
    "com.apple.security.device.audio-input",
    "com.apple.security.device.camera",
    "com.apple.security.cs.disable-library-validation",
  ]);
  assert.deepEqual(keys(restricted), [
    ...keys(plain),
    "com.apple.application-identifier",
    "com.apple.developer.team-identifier",
    "keychain-access-groups",
  ]);
  const config = JSON.parse(
    readFileSync(join(root, "src-tauri/tauri.conf.json"), "utf8"),
  );
  assert.ok(
    restricted.includes(`<string>EYF346PHUG.${config.identifier}</string>`),
  );
  assert.equal(config.bundle.macOS.entitlements, "entitlements.plist");
  // The profile reaches the app only through the generated candidate config.
  assert.equal(config.bundle.macOS.files, undefined);
  const generate = (profile) => {
    const dir = temp(t);
    const env = {
      ...process.env,
      RUNNER_TEMP: dir,
      GITHUB_ENV: join(dir, "env"),
      GITHUB_OUTPUT: join(dir, "outputs"),
      PREVIEW_VERSION: version,
      RELEASE_VERSION: "",
      BUZZ_PROVISIONING_PROFILE: profile,
    };
    const result = spawnSync(
      process.execPath,
      ["scripts/candidate-version.mjs"],
      { cwd: root, env, encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(readFileSync(join(dir, "candidate.json"), "utf8"));
  };
  assert.equal(generate("").bundle.macOS, undefined);
  assert.deepEqual(generate("/tmp/embedded.provisionprofile").bundle.macOS, {
    files: { "embedded.provisionprofile": "/tmp/embedded.provisionprofile" },
  });
});

test("preview version is one patch above the highest stable tag reachable from the commit", (t) => {
  const dir = temp(t);
  const git = (...args) =>
    spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  const commit = () =>
    git(
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@example.com",
      "commit",
      "--allow-empty",
      "-qm",
      "fixture",
    );
  const derive = (ref = "HEAD") => {
    const output = join(dir, `output-${Math.random()}`);
    const result = spawnSync(
      process.execPath,
      [join(root, "scripts/preview-version.mjs"), ref],
      {
        cwd: dir,
        env: {
          ...process.env,
          GITHUB_OUTPUT: output,
        },
        encoding: "utf8",
      },
    );
    if (result.status !== 0) return { error: result.stderr };
    const version = result.stdout.trim();
    assert.equal(readFileSync(output, "utf8"), `version=${version}\n`);
    return version;
  };
  git("init", "-q");
  commit();
  assert.match(derive().error, /No stable vX\.Y\.Z tag is reachable/);
  // Betas, previews and malformed tags never count.
  for (const tag of ["v9.0.0-beta.1", "v9.0.0-preview.1", "v09.0.0", "9.0.0"])
    git("tag", tag);
  assert.match(derive().error, /No stable/);
  git("tag", "v1.0.1");
  assert.equal(derive(), "1.0.2-preview.1");
  // The counter follows published preview tags of the same base, on any
  // commit, compared numerically; old-format, beta and malformed tags are ignored.
  git("tag", "v1.0.2-preview.1");
  assert.equal(derive(), "1.0.2-preview.2");
  for (const tag of [
    "v1.0.2-preview.9",
    "v1.0.2-preview.10",
    "v1.0.2-preview.300.1",
    "v1.0.2-preview.099",
    "v1.0.2-beta.50",
    "v1.0.20-preview.70",
    "v1.0.2-preview.80-x",
  ])
    git("tag", tag);
  assert.equal(derive(), "1.0.2-preview.11");
  // Unchanged until its tag is published, so a re-run reuses the number.
  assert.equal(derive(), "1.0.2-preview.11");
  // Numeric, not lexical, order picks the highest release.
  commit();
  git("tag", "v1.0.10");
  git("tag", "v1.0.9");
  // A new base starts over at 1.
  assert.equal(derive(), "1.0.11-preview.1");
  // A tag on a later commit is not in an earlier commit's history.
  commit();
  git("tag", "v1.1.0");
  git("tag", "v1.1.1-preview.4", "HEAD~2");
  assert.equal(derive(), "1.1.1-preview.5");
  assert.equal(derive("HEAD~1"), "1.0.11-preview.1");
});
