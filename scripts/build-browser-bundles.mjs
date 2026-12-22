#!/usr/bin/env node
// Builds the shared browser test bundles once per revision and stamps them with
// revision + SHA256SUMS so CI shards reuse immutable assets instead of running
// identical Vite builds in every Playwright worker.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  link,
  mkdir,
  readdir,
  readFile,
  unlink,
  writeFile,
} from "node:fs/promises";
import { availableParallelism } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  buildBundleKey,
  compileAppBundle,
  normalizeBuildOptions,
  PREBUILT_BUNDLE_PRESETS,
} from "../tests/browser/build.mjs";
import { run } from "../tests/browser/run-command.mjs";

const execFileAsync = promisify(execFile);
const scriptPath = fileURLToPath(import.meta.url);

async function collectFiles(dir, prefix = "") {
  const entries = await readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const files = [];
  for (const entry of entries) {
    const rel = prefix ? posix.join(prefix, entry.name) : entry.name;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectFiles(full, rel)));
    } else if (entry.isFile()) {
      files.push({ rel, full });
    }
  }
  return files;
}

// Single-preset child mode: keeps each Vite build's NODE_ENV isolated while
// letting the parent build presets concurrently across cores.
if (process.argv[2] === "--preset") {
  const [, , , presetName, outDir] = process.argv;
  const preset = PREBUILT_BUNDLE_PRESETS.find((p) => p.name === presetName);
  if (!preset || !outDir) {
    console.error(
      "Usage: node scripts/build-browser-bundles.mjs --preset <name> <out-dir>",
    );
    process.exit(2);
  }
  const normalized = normalizeBuildOptions(preset.options);
  const key = buildBundleKey(normalized);
  const { durationMs } = await compileAppBundle(normalized, outDir);
  console.log(
    `Built prebuilt browser bundle "${preset.name}" (${key.slice(0, 12)}) in ${(durationMs / 1000).toFixed(2)}s`,
  );
  process.exit(0);
}

const targetArg = process.argv[2];
if (!targetArg) {
  console.error("Usage: node scripts/build-browser-bundles.mjs <output-dir>");
  process.exit(2);
}

const outputDir = resolve(process.cwd(), targetArg);
const revision = run("git", ["rev-parse", "HEAD"]).trim();

await mkdir(dirname(outputDir), { recursive: true });
await mkdir(outputDir);

const concurrency = Math.min(
  PREBUILT_BUNDLE_PRESETS.length,
  Math.max(1, Math.min(4, Math.floor(availableParallelism() / 2) || 1)),
);

const queue = [...PREBUILT_BUNDLE_PRESETS];
await Promise.all(
  Array.from({ length: concurrency }, async () => {
    while (queue.length > 0) {
      const preset = queue.shift();
      const outDir = join(outputDir, preset.name, "dist");
      const { stdout, stderr } = await execFileAsync(
        process.execPath,
        [scriptPath, "--preset", preset.name, outDir],
        { cwd: process.cwd() },
      );
      if (stdout) process.stdout.write(stdout);
      if (stderr) process.stderr.write(stderr);
    }
  }),
);

const bundles = {};
const fileEntries = [];
for (const preset of PREBUILT_BUNDLE_PRESETS) {
  const relDir = posix.join(preset.name, "dist");
  const outDir = join(outputDir, preset.name, "dist");
  const normalized = normalizeBuildOptions(preset.options);
  const key = buildBundleKey(normalized);
  bundles[key] = {
    name: preset.name,
    dir: relDir,
    options: normalized,
  };
  fileEntries.push(...(await collectFiles(outDir, relDir)));
}

const manifestPath = join(outputDir, "manifest.json");
const manifest = {
  version: 1,
  revision,
  bundles,
};
await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
await writeFile(join(outputDir, "revision"), `${revision}\n`, "utf8");

fileEntries.push({ rel: "manifest.json", full: manifestPath });
fileEntries.sort((a, b) => a.rel.localeCompare(b.rel));

// Hardlink identical emitted files across presets (e.g. shared Shiki grammars,
// fonts, WASM) so `tar -cf` stores each unique payload once while preserving
// independent read-only dist/ trees after extraction.
const firstByDigest = new Map();
let deduplicated = 0;
const checksums = [];
for (const { rel, full } of fileEntries) {
  const digest = createHash("sha256")
    .update(await readFile(full))
    .digest("hex");
  checksums.push(`${digest}  ${rel}`);
  if (rel === "manifest.json") continue;
  const canonical = firstByDigest.get(digest);
  if (canonical) {
    await unlink(full);
    await link(canonical, full);
    deduplicated += 1;
  } else {
    firstByDigest.set(digest, full);
  }
}
await writeFile(
  join(outputDir, "SHA256SUMS"),
  `${checksums.join("\n")}\n`,
  "utf8",
);
console.log(
  `Wrote ${PREBUILT_BUNDLE_PRESETS.length} prebuilt browser bundles (${checksums.length} hashed files, ${deduplicated} hardlinked duplicates) to ${outputDir}`,
);
