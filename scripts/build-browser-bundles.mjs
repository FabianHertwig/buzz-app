#!/usr/bin/env node
// Builds the shared browser test bundles once per revision and stamps them with
// revision + SHA256SUMS so CI shards reuse immutable assets instead of running
// identical Vite builds in every Playwright worker.
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, posix, resolve } from "node:path";
import {
  buildBundleKey,
  compileAppBundle,
  normalizeBuildOptions,
  PREBUILT_BUNDLE_PRESETS,
} from "../tests/browser/build.mjs";
import { run } from "../tests/browser/run-command.mjs";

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

const targetArg = process.argv[2];
if (!targetArg) {
  console.error("Usage: node scripts/build-browser-bundles.mjs <output-dir>");
  process.exit(2);
}

const outputDir = resolve(process.cwd(), targetArg);
const revision = run("git", ["rev-parse", "HEAD"]).trim();

await mkdir(dirname(outputDir), { recursive: true });
await mkdir(outputDir);

const bundles = {};
const fileEntries = [];

for (const preset of PREBUILT_BUNDLE_PRESETS) {
  const relDir = posix.join(preset.name, "dist");
  const outDir = join(outputDir, preset.name, "dist");
  const normalized = normalizeBuildOptions(preset.options);
  const key = buildBundleKey(normalized);
  const { durationMs } = await compileAppBundle(normalized, outDir);
  bundles[key] = {
    name: preset.name,
    dir: relDir,
    options: normalized,
  };
  fileEntries.push(...(await collectFiles(outDir, relDir)));
  console.log(
    `Built prebuilt browser bundle "${preset.name}" (${key.slice(0, 12)}) in ${(durationMs / 1000).toFixed(2)}s`,
  );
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

const checksums = [];
for (const { rel, full } of fileEntries) {
  const digest = createHash("sha256")
    .update(await readFile(full))
    .digest("hex");
  checksums.push(`${digest}  ${rel}`);
}
await writeFile(
  join(outputDir, "SHA256SUMS"),
  `${checksums.join("\n")}\n`,
  "utf8",
);
console.log(
  `Wrote ${PREBUILT_BUNDLE_PRESETS.length} prebuilt browser bundles (${checksums.length} hashed files) to ${outputDir}`,
);
