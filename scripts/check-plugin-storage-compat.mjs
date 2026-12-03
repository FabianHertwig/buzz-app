#!/usr/bin/env node
// Checks that saved plugin storage written by one revision is read and
// cleaned up correctly by another. It builds each revision's own test
// executables in its own clean checkout, then runs them in turn against the
// same synthetic folders: data stays put while the executable changes.
//
//   node scripts/check-plugin-storage-compat.mjs \
//     --foundation <checkout> --foundation-ref <commit> \
//     --newer <checkout> --newer-ref <commit> --out <new folder>
//
// Every child gets only an allowlisted environment with a synthetic HOME and
// empty native build inputs, so no build script reads a checkout's .env.local.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";

const COMPILE_MS = 30 * 60_000;
const CHILD_MS = 30_000;
const TOTAL_MS = 90 * 60_000;
const SENTINEL = ".buzz-storage-compat-fixture";
const SENTINEL_TEXT = "synthetic storage compatibility case\n";
const FIXTURE_TEST = "sign_out::tests::compatibility_fixture_step";
const EMPTY_BUILD_INPUTS = [
  "BUZZ_BUILDERLAB_URL",
  "BUZZ_DEV_VIEWER",
  "BUZZ_BUILDERLAB_APPS_DOMAIN",
  "BUZZ_BUILDERLAB_APPS_CONTROL_PLANE",
  "BUZZ_BUILD_MANAGED_PLUGINS_URL",
  "BUZZ_BUILD_MANAGED_PLUGINS_SIGNER",
];
const RECORDED_FILES = [
  "Cargo.lock",
  "crates/plugin-manager/src/secret_slots.rs",
  "crates/plugin-manager/src/secret_vault.rs",
  "crates/plugin-manager/examples/fixture-bridge.rs",
  "src-tauri/src/sign_out.rs",
  "src-tauri/src/sign_out/tests.rs",
  "scripts/check-plugin-storage-compat.mjs",
];
const UNRELATED = "example.compat-unrelated";
const SECRETS = "example.compat-secrets";
const ORIGIN = "https://api.example.com";

const started = Date.now();
const receipt = {
  started: new Date(started).toISOString(),
  children: [],
  roles: {},
};

function fail(message) {
  throw new Error(message);
}

function options(argv) {
  const wanted = [
    "--foundation",
    "--foundation-ref",
    "--newer",
    "--newer-ref",
    "--out",
  ];
  const values = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!wanted.includes(argv[i]) || argv[i + 1] === undefined) {
      fail(`Usage: ${wanted.map((name) => `${name} <value>`).join(" ")}`);
    }
    values[argv[i].slice(2)] = argv[i + 1];
  }
  for (const name of wanted) {
    if (!values[name.slice(2)]) fail(`Missing ${name}`);
  }
  for (const name of ["foundation", "newer", "out"]) {
    if (!isAbsolute(values[name])) fail(`--${name} must be absolute`);
  }
  for (const name of ["foundation-ref", "newer-ref"]) {
    if (!/^[0-9a-f]{40}$/.test(values[name]))
      fail(`--${name} must be a full commit ID`);
  }
  return values;
}

function childEnvironment(home, extra = {}) {
  for (const name of ["PATH", "CARGO_HOME", "RUSTUP_HOME"]) {
    if (!process.env[name]) fail(`${name} must be set (activate Hermit first)`);
  }
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    CARGO_HOME: process.env.CARGO_HOME,
    RUSTUP_HOME: process.env.RUSTUP_HOME,
    RUSTUP_AUTO_INSTALL: "0",
    TMPDIR: process.env.TMPDIR ?? "/tmp",
    USER: process.env.USER ?? "",
    LOGNAME: process.env.USER ?? "",
    LANG: "C.UTF-8",
    GIT_OPTIONAL_LOCKS: "0",
    CARGO_BUILD_JOBS: "2",
    BUZZ_TEST_WORKERS: "1",
    CARGO_TERM_COLOR: "never",
    ...extra,
  };
  for (const name of EMPTY_BUILD_INPUTS) env[name] = "";
  return env;
}

let logs;
let home;

// Runs one bounded child, keeps its output and fails unless `expect` holds.
function run(
  label,
  command,
  args,
  { cwd, env = childEnvironment(home), limit = CHILD_MS, expect = 0 },
) {
  const remaining = TOTAL_MS - (Date.now() - started);
  if (remaining <= 0) fail(`Total time bound reached before ${label}`);
  const index = String(receipt.children.length + 1).padStart(2, "0");
  const begun = Date.now();
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
    timeout: Math.min(limit, remaining),
    killSignal: "SIGKILL",
  });
  const name = `${index}_${label.replace(/[^A-Za-z0-9.-]+/g, "_")}`;
  writeFileSync(join(logs, `${name}.stdout`), result.stdout ?? "", {
    flag: "wx",
  });
  writeFileSync(join(logs, `${name}.stderr`), result.stderr ?? "", {
    flag: "wx",
  });
  const entry = {
    label,
    command: [command, ...args].join(" "),
    cwd,
    began: new Date(begun).toISOString(),
    seconds: (Date.now() - begun) / 1000,
    status: result.status,
    signal: result.signal,
    error: result.error?.message ?? null,
    log: name,
  };
  receipt.children.push(entry);
  if (result.error || result.signal)
    fail(`${label}: ${result.error?.message ?? result.signal}`);
  if (result.status !== expect)
    fail(`${label}: exit ${result.status}, expected ${expect}`);
  return result;
}

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function git(label, checkout, args) {
  return run(label, "git", ["-C", checkout, ...args], {
    cwd: checkout,
  }).stdout.trim();
}

// The checkout must be clean and exactly at its expected commit.
function pinned(role, checkout, ref) {
  const head = git(`${role}-head`, checkout, ["rev-parse", "HEAD"]);
  if (head !== ref) fail(`${role} is at ${head}, expected ${ref}`);
  const status = git(`${role}-status`, checkout, [
    "status",
    "--porcelain",
    "--untracked-files=all",
  ]);
  if (status !== "") fail(`${role} checkout is not clean:\n${status}`);
  return {
    commit: head,
    tree: git(`${role}-tree`, checkout, ["rev-parse", "HEAD^{tree}"]),
    blobs: git(`${role}-blobs`, checkout, [
      "ls-tree",
      "HEAD",
      "--",
      ...RECORDED_FILES,
    ]),
    sha256: Object.fromEntries(
      RECORDED_FILES.map((file) => [file, sha256(join(checkout, file))]),
    ),
  };
}

// The one executable Cargo reports for the selected target.
function artifact(role, label, checkout, args, select) {
  const result = run(`${role}-${label}`, "cargo", args, {
    cwd: checkout,
    limit: COMPILE_MS,
  });
  const matches = result.stdout
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line))
    .filter(
      (message) => message.reason === "compiler-artifact" && message.executable,
    )
    .filter(select);
  if (matches.length !== 1)
    fail(`${role} ${label}: ${matches.length} matching executables`);
  const [{ executable, fresh }] = matches;
  if (
    !executable.startsWith(`${join(checkout, "target")}/`) ||
    !existsSync(executable)
  ) {
    fail(`${role} ${label}: unexpected executable ${executable}`);
  }
  return { executable, fresh, sha256: sha256(executable) };
}

function build(role, checkout, ref) {
  const before = pinned(role, checkout, ref);
  const manifest = join(checkout, "src-tauri/Cargo.toml");
  const tests = artifact(
    role,
    "lib-tests",
    checkout,
    [
      "test",
      "-p",
      "Buzz",
      "--lib",
      "--locked",
      "--offline",
      "--no-run",
      "--message-format=json",
    ],
    (message) =>
      message.manifest_path === manifest &&
      message.profile.test &&
      // A cdylib/staticlib/rlib target reports its crate types, never "lib".
      message.target.name === "buzz_foundation_lib",
  );
  const bridge = artifact(
    role,
    "fixture-bridge",
    checkout,
    [
      "build",
      "-p",
      "buzzodz-plugins",
      "--example",
      "fixture-bridge",
      "--features",
      "test-support",
      "--locked",
      "--offline",
      "--message-format=json",
    ],
    (message) =>
      message.target.name === "fixture-bridge" &&
      message.target.kind.includes("example"),
  );
  const cargo = run(
    `${role}-cargo-version`,
    "cargo",
    ["--version", "--verbose"],
    { cwd: checkout },
  );
  const rustc = run(
    `${role}-rustc-version`,
    "rustc",
    ["--version", "--verbose"],
    { cwd: checkout },
  );
  return {
    checkout,
    pinned: before,
    cargo: cargo.stdout.trim(),
    rustc: rustc.stdout.trim(),
    tests,
    bridge,
  };
}

// An executable must still be the one built for its role.
function unchanged(role, kind) {
  const built = receipt.roles[role][kind];
  if (sha256(built.executable) !== built.sha256)
    fail(`${role} ${kind} executable changed`);
  return built.executable;
}

function step(role, root, name) {
  const result = run(
    `${role}-${name}`,
    unchanged(role, "tests"),
    ["--ignored", "--exact", FIXTURE_TEST, "--nocapture", "--test-threads=1"],
    {
      cwd: root,
      env: childEnvironment(home, {
        BUZZ_COMPAT_ROOT: root,
        BUZZ_COMPAT_STEP: name,
      }),
    },
  );
  const out = result.stdout;
  const exactlyOne =
    out.includes("running 1 test") &&
    out.includes(`compatibility fixture step ${name}: passed`) &&
    out.includes(`test ${FIXTURE_TEST} ... `) &&
    /test result: ok\. 1 passed; 0 failed; 0 ignored;/.test(out);
  if (!exactlyOne)
    fail(`${role} ${name}: the fixture did not run exactly once and pass`);
}

function bridge(role, registry, args, expect = 0) {
  const result = run(
    `${role}-bridge-${args[0]}`,
    unchanged(role, "bridge"),
    [registry, ...args],
    {
      cwd: registry,
      expect,
    },
  );
  return expect === 0 ? JSON.parse(result.stdout) : result;
}

function plugin(catalog, id) {
  return catalog.catalog.plugins.find((entry) => entry.manifest.id === id);
}

// What a later read must still see of an installed plugin.
function state(entry) {
  if (!entry) fail("an installed plugin is missing from the catalog");
  return JSON.stringify({
    manifest: entry.manifest,
    enabled: entry.enabled,
    revision: entry.revision,
    hasSignature: entry.hasSignature,
    error: entry.error,
  });
}

function source(folder, manifest) {
  mkdirSync(folder);
  writeFileSync(join(folder, "manifest.json"), JSON.stringify(manifest));
  writeFileSync(join(folder, "plugin.js"), "export function apply() {}\n");
  return folder;
}

function secretsManifest(id, pathPrefix) {
  return {
    id,
    name: "Compat secrets",
    apiVersion: 1,
    host: {
      commands: [],
      networkOrigins: [ORIGIN],
      secrets: [
        {
          id: "api-key",
          label: "Example key",
          origins: [ORIGIN],
          header: "Authorization",
          scheme: "Bearer",
          pathPrefixes: [pathPrefix],
        },
      ],
    },
  };
}

function registryJourney(out) {
  const folder = join(out, "registry");
  const registry = join(folder, "home");
  mkdirSync(registry, { recursive: true });
  const unrelated = source(join(folder, "unrelated"), {
    id: UNRELATED,
    name: "Compat unrelated",
    apiVersion: 1,
  });
  const secrets = source(
    join(folder, "secrets"),
    secretsManifest(SECRETS, "/v1/"),
  );
  const refused = source(
    join(folder, "refused"),
    secretsManifest("example.compat-refused", "/v1;a/"),
  );
  const results = {};

  bridge("foundation", registry, ["sign", unrelated]);
  bridge("foundation", registry, ["install", unrelated]);
  bridge("newer", registry, ["sign", secrets]);
  bridge("newer", registry, ["install", secrets]);
  const enabled = bridge("newer", registry, ["change", "enable", SECRETS]);
  const written = plugin(enabled, SECRETS);
  if (!written?.enabled || !written.hasSignature)
    fail("newer did not enable signed S");
  const unrelatedState = state(plugin(enabled, UNRELATED));

  const read = bridge("foundation", registry, ["catalog"]);
  if (state(plugin(read, SECRETS)) !== state(written))
    fail("foundation read S differently");
  if (state(plugin(read, UNRELATED)) !== unrelatedState)
    fail("foundation read U differently");
  const disabled = bridge("foundation", registry, [
    "change",
    "disable",
    SECRETS,
  ]);
  const off = plugin(disabled, SECRETS);
  if (off?.enabled !== false) fail("foundation did not disable S");

  const reread = bridge("newer", registry, ["catalog"]);
  if (state(plugin(reread, SECRETS)) !== state(off))
    fail("newer read the disabled S differently");
  if (plugin(reread, SECRETS).revision !== written.revision)
    fail("S's revision changed");
  if (state(plugin(reread, UNRELATED)) !== unrelatedState)
    fail("newer read U differently");
  results.secretsRevision = written.revision;

  // Unsigned under an absent trust policy, so only the declaration can refuse it.
  for (const role of ["foundation", "newer"]) {
    const refusal = bridge(role, registry, ["install", refused], 101);
    if (!refusal.stderr.includes("Invalid secret slot declaration")) {
      fail(`${role} refused the semicolon package for another reason`);
    }
    const after = bridge(role, registry, ["catalog"]);
    if (plugin(after, "example.compat-refused"))
      fail(`${role} admitted the semicolon package`);
    if (state(plugin(after, SECRETS)) !== state(off))
      fail(`${role} catalog changed S`);
    if (state(plugin(after, UNRELATED)) !== unrelatedState)
      fail(`${role} catalog changed U`);
  }
  results.passed = true;
  return results;
}

const CASES = {
  A: [
    ["newer", "seed"],
    ["foundation", "prepare-plain"],
    ["foundation", "resume-plain"],
    ["newer", "check-plain"],
  ],
  B: [
    ["newer", "seed"],
    ["foundation", "prepare-erase"],
    ["foundation", "resume-erase"],
    ["newer", "check-erase"],
  ],
  C: [
    ["newer", "seed"],
    ["foundation", "prepare-plain"],
    ["foundation", "resume-fail-human"],
    ["newer", "resume-plain"],
    ["newer", "check-plain"],
  ],
  D: [
    ["newer", "seed"],
    ["newer", "prepare-plain"],
    ["newer", "resume-fail-human"],
    ["foundation", "resume-plain"],
    ["newer", "check-plain"],
  ],
};

function signOutCases(out) {
  const results = {};
  for (const [name, steps] of Object.entries(CASES)) {
    const root = join(out, "cases", name);
    mkdirSync(join(root, "control"), { recursive: true });
    writeFileSync(join(root, SENTINEL), SENTINEL_TEXT, { flag: "wx" });
    for (const [role, stepName] of steps) step(role, root, stepName);
    results[name] = steps.map(([role, stepName]) => `${role}:${stepName}`);
  }
  return results;
}

function main() {
  const values = options(process.argv.slice(2));
  if (existsSync(values.out)) fail("--out must not exist yet");
  mkdirSync(values.out, { recursive: true });
  const out = realpathSync(values.out);
  if (out !== values.out) fail(`--out must be canonical: ${out}`);
  logs = join(out, "logs");
  home = join(out, "home");
  mkdirSync(logs);
  mkdirSync(home);
  receipt.environment = {
    allowlisted: Object.keys(childEnvironment(home)).sort(),
    home,
  };
  try {
    receipt.roles.foundation = build(
      "foundation",
      values.foundation,
      values["foundation-ref"],
    );
    receipt.roles.newer = build("newer", values.newer, values["newer-ref"]);
    receipt.registry = registryJourney(out);
    receipt.cases = signOutCases(out);
    for (const role of ["foundation", "newer"]) {
      const checkout = receipt.roles[role].checkout;
      const after = pinned(`${role}-after`, checkout, values[`${role}-ref`]);
      if (
        JSON.stringify(after) !== JSON.stringify(receipt.roles[role].pinned)
      ) {
        fail(`${role} checkout changed during the run`);
      }
      unchanged(role, "tests");
      unchanged(role, "bridge");
    }
    receipt.outcome = "passed";
  } catch (error) {
    receipt.outcome = "failed";
    receipt.failure = error.message;
  }
  receipt.seconds = (Date.now() - started) / 1000;
  writeFileSync(
    join(out, "receipt.json"),
    `${JSON.stringify(receipt, null, 2)}\n`,
    { flag: "wx" },
  );
  console.log(
    `${receipt.outcome}${receipt.failure ? `: ${receipt.failure}` : ""}`,
  );
  console.log(`receipt: ${join(out, "receipt.json")}`);
  process.exitCode = receipt.outcome === "passed" ? 0 : 1;
}

main();
