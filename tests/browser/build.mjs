import { fixtureAliases } from "../relay-config.ts";
import { run } from "./run-command.mjs";
import { build } from "./vite-server.mjs";
import react from "@vitejs/plugin-react";
import { createHash } from "node:crypto";
import { access, cp, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The browser build swaps a fixture for the pairing screen the mobile card shows.
const PAIRING_CARD = "src/features/pairing/MobileApp.tsx";
const PAIRING_IMPORT = 'import { PairingSettings } from "./PairingSettings";';

// Text only the Diagnostics tools render. A release bundle has none of it and
// a bundle with Diagnostics has all of it, so a renamed label fails as well.
const DIAGNOSTICS_LABELS = [
  "Remove from outbox",
  "Capture timings",
  "Export timings",
  "Partial roster",
  "Refresh groups and stars",
  "Refresh messages",
  "Mark as read through loaded messages",
  "Read sync:",
  "Live updates:",
  "Last rejection:",
  "Saved groups and stars:",
];

const BUILD_OPTION_KEYS = [
  "developmentReact",
  "builderlabLogin",
  "federatedIdentity",
  "pluginFixtures",
  "companionFixture",
  "localAgentActivity",
  "pairingFixture",
  "startupFailureFixture",
  "diagnostics",
  "installOnlyRecommendations",
  "relayPolicy",
  "publisherCatalog",
];
const BUILD_OPTION_SET = new Set(BUILD_OPTION_KEYS);

// Prebuilt in CI once per revision and shared read-only across browser shards.
// Covers the dominant compile-time flag combinations (~94% of built-app spec
// files); any other option combination falls back to an on-demand worker build.
export const PREBUILT_BUNDLE_PRESETS = [
  {
    name: "default",
    options: {
      diagnostics: true,
      installOnlyRecommendations: [],
    },
  },
  {
    name: "plugin-fixtures",
    options: {
      diagnostics: true,
      pluginFixtures: true,
      installOnlyRecommendations: [],
    },
  },
  {
    name: "development-react",
    options: {
      diagnostics: true,
      developmentReact: true,
      installOnlyRecommendations: [],
    },
  },
  {
    name: "local-agent-activity",
    options: {
      diagnostics: true,
      localAgentActivity: true,
      installOnlyRecommendations: [],
    },
  },
  {
    name: "local-agent-activity-resumable",
    options: {
      diagnostics: true,
      localAgentActivity: "resumable",
      installOnlyRecommendations: [],
    },
  },
  {
    name: "companion-fixture",
    options: {
      diagnostics: true,
      companionFixture: true,
      installOnlyRecommendations: [],
    },
  },
];

const root = fileURLToPath(new URL("../../", import.meta.url));
const profiling = !!process.env.PERF_PROFILE;
// CPU profiles (`PERF_PROFILE=1 bin/pnpm perf`) need function names and
// source positions.
const profiledBuild = profiling ? { minify: false, sourcemap: true } : {};

let cachedHeadRevision;
function headRevision() {
  if (!cachedHeadRevision)
    cachedHeadRevision = run("git", ["rev-parse", "HEAD"]).trim();
  return cachedHeadRevision;
}

/** Canonicalizes every compile-time buildApp option and rejects unknown keys. */
export function normalizeBuildOptions(options = {}) {
  for (const key of Object.keys(options)) {
    if (!BUILD_OPTION_SET.has(key)) {
      throw new Error(
        `Unknown buildApp option "${key}". Register it in BUILD_OPTION_KEYS in tests/browser/build.mjs so prebuilt bundles never match the wrong flags.`,
      );
    }
  }
  return {
    developmentReact: Boolean(options.developmentReact),
    builderlabLogin: Boolean(options.builderlabLogin),
    federatedIdentity: Boolean(options.federatedIdentity),
    pluginFixtures: Boolean(options.pluginFixtures),
    companionFixture: Boolean(options.companionFixture),
    localAgentActivity:
      options.localAgentActivity === "resumable"
        ? "resumable"
        : Boolean(options.localAgentActivity),
    pairingFixture: Boolean(options.pairingFixture),
    startupFailureFixture: Boolean(options.startupFailureFixture),
    diagnostics: Boolean(options.diagnostics),
    installOnlyRecommendations:
      options.installOnlyRecommendations === undefined
        ? undefined
        : options.installOnlyRecommendations,
    publisherCatalog: options.publisherCatalog ?? undefined,
    relayPolicy:
      options.relayPolicy === undefined ? undefined : options.relayPolicy,
  };
}

/** Deterministic SHA-256 key over all normalized buildApp options. */
export function buildBundleKey(options = {}) {
  return createHash("sha256")
    .update(JSON.stringify(normalizeBuildOptions(options)))
    .digest("hex");
}

/** Keeps a profiled bundle and its source maps beside the run's profiles. */
async function keepProfiledBundle(outDir) {
  if (!profiling || !process.env.PERF_RUN_DIR) return;
  await cp(outDir, join(process.env.PERF_RUN_DIR, "dist"), {
    recursive: true,
  });
}

function createBuildConfig(normalized, outDir) {
  const {
    developmentReact,
    builderlabLogin,
    federatedIdentity,
    pluginFixtures,
    companionFixture,
    localAgentActivity,
    pairingFixture,
    startupFailureFixture,
    diagnostics,
    installOnlyRecommendations,
    relayPolicy,
    publisherCatalog,
  } = normalized;
  let pairingSwapped = false;
  const config = {
    root,
    mode: "production",
    configFile: false,
    envFile: false, // Never read the developer's live identity configuration.
    logLevel: "error",
    plugins: [
      react(),
      ...(pairingFixture
        ? [
            {
              name: "pairing-fixture",
              transform(code, id) {
                if (id !== join(root, PAIRING_CARD)) return;
                if (!code.includes(PAIRING_IMPORT))
                  throw new Error(
                    `${PAIRING_CARD} no longer imports PairingSettings as the pairing fixture expects.`,
                  );
                pairingSwapped = true;
                return code.replace(
                  PAIRING_IMPORT,
                  `import { PairingFixture as PairingSettings } from ${JSON.stringify(join(root, "tests/browser/pairing-fixture.tsx"))};`,
                );
              },
              buildEnd(error) {
                // A moved card would otherwise build the real pairing screen.
                if (!error && !pairingSwapped)
                  throw new Error(
                    `The pairing fixture never replaced ${PAIRING_CARD}.`,
                  );
              },
            },
          ]
        : []),
      ...(pluginFixtures || companionFixture
        ? [
            {
              name: "fixture-installed-plugins",
              transform(code, id) {
                if (id !== join(root, "src/bundled/index.ts")) return;
                const source = pluginFixtures
                  ? "plugin-fixtures"
                  : "companion-fixture";
                const exported = pluginFixtures
                  ? "fixturePlugins"
                  : "companionPlugins";
                // Keep the companion after the built-ins so catalog scrolling
                // remains part of its focus-restoration journey.
                const injected = pluginFixtures
                  ? code.replace("= [", `= [ ...${exported},`)
                  : code.replace(/\];\s*$/, `].concat(${exported});`);
                return `import { ${exported} } from ${JSON.stringify(join(root, `tests/browser/${source}.tsx`))};\n${injected}`;
              },
            },
          ]
        : []),
    ],
    define: {
      ...(publisherCatalog
        ? {
            "import.meta.env.VITE_BUZZ_PLUGIN_CATALOG_ENABLED": '"1"',
            "import.meta.env.VITE_BUZZ_PLUGIN_CATALOG_NAME": JSON.stringify(
              publisherCatalog.name,
            ),
            "import.meta.env.VITE_BUZZ_PLUGIN_CATALOG_LEGACY_ID":
              JSON.stringify(publisherCatalog.legacyId),
          }
        : {}),

      "import.meta.env.VITE_BUZZ_INSTALL_ONLY_RECOMMENDATIONS": JSON.stringify(
        JSON.stringify(installOnlyRecommendations),
      ),
      ...(builderlabLogin
        ? {
            "import.meta.env.VITE_BUZZ_BUILDERLAB_URL":
              '"https://app.builderlab.xyz"',
          }
        : {}),
      ...(federatedIdentity
        ? { "import.meta.env.VITE_BUZZ_FEDERATED_IDENTITY": '"1"' }
        : {}),
      "import.meta.env.VITE_BUZZ_RELAY_POLICY":
        JSON.stringify(relayPolicy) ?? "undefined",
      ...(developmentReact ? { "import.meta.env.DEV": "true" } : {}),
      "import.meta.env.VITE_BUZZ_LIVE": '"1"',
      "import.meta.env.VITE_BUZZ_TEST_DIAGNOSTICS": diagnostics ? '"1"' : '"0"',
      "import.meta.env.VITE_BUZZ_TEST_RESUME_AGENTS": JSON.stringify(
        localAgentActivity === "resumable",
      ),
      "import.meta.env.VITE_BUZZ_COMMUNITY_ALIASES":
        JSON.stringify(fixtureAliases),
      ...(developmentReact ? { "process.env.NODE_ENV": '"development"' } : {}),
    },
    build: {
      outDir,
      emptyOutDir: true,
      ...profiledBuild,
    },
    // As in vite.config.ts, for the diff highlighting worker.
    worker: { format: "es" },
  };
  // Fixture histories are signed in 2023, so the 30-day read floor would read
  // every one of them. Journeys assert unread behavior, not retention; the
  // floor itself is covered by read-state unit tests.
  config.plugins.push({
    name: "fixture-read-floor",
    enforce: "pre",
    transform(code, id) {
      if (id !== join(root, "src/features/relay/read-state.ts")) return;
      const seam = "floor = () => now() - READ_RETENTION_SECONDS,";
      if (!code.includes(seam)) throw new Error("Missing read floor seam");
      return code.replace(seam, "floor = () => 0,");
    },
  });
  if (startupFailureFixture)
    config.plugins.push({
      name: "fixture-startup-failure",
      // Before TypeScript is stripped, so the seams are the source's.
      enforce: "pre",
      transform(code, id) {
        const seams = {
          [join(root, "src/app/services.ts")]: [
            [
              "export function createServices() {",
              "services",
              "Fixture startup failure: storage unavailable",
            ],
          ],
          [join(root, "src/app/App.tsx")]: [
            [
              "export function App({ services }: { services: AppServices }) {",
              "render",
              "Fixture startup failure: render",
            ],
            // Renders again on each navigation, with no boundary above it.
            [
              "function ConnectedAppContent({ services }: { services: AppServices }) {",
              "running",
              "Fixture crash after launch",
            ],
          ],
        };
        const file = seams[id];
        if (!file) return;
        for (const [line, where, message] of file) {
          if (!code.includes(line))
            throw new Error(`Missing startup failure seam in ${id}`);
          code = code.replace(
            line,
            `${line}\n  if (window.__buzzFixtureStartupFailure === ${JSON.stringify(where)}) throw new Error(${JSON.stringify(message)});`,
          );
        }
        return code;
      },
    });
  if (localAgentActivity)
    config.plugins.push({
      name: "fixture-local-agent",
      transform(code, id) {
        const fixture = JSON.stringify(
          join(root, "tests/browser/local-agents-fixture.ts"),
        );
        if (id === join(root, "src/features/agents/native.ts")) {
          const start = code.indexOf("export const nativeAgents =");
          if (start < 0) throw new Error("Missing native Agents seam");
          return (
            code.slice(0, start) +
            `import { localAgentsNative } from ${fixture};\nexport const nativeAgents = localAgentsNative;`
          );
        }
        if (id === join(root, "src/bundled/index.ts"))
          return (
            `import { localAgentPlugin } from ${fixture};\n` +
            code.replace("= [", "= [localAgentPlugin,")
          );
      },
    });
  return config;
}

/** Compiles one browser app bundle into `outDir` and checks Diagnostics gating. */
export async function compileAppBundle(options, outDir) {
  const normalized = normalizeBuildOptions(options);
  const config = createBuildConfig(normalized, outDir);
  const start = performance.now();
  await build(config);
  const durationMs = performance.now() - start;
  // Development React reads the developer signal at run time, so that
  // bundle always carries the tools.
  if (!normalized.developmentReact) {
    const assets = join(outDir, "assets");
    const scripts = await Promise.all(
      (await readdir(assets))
        .filter((name) => name.endsWith(".js"))
        .map((name) => readFile(join(assets, name), "utf8")),
    );
    const carried = DIAGNOSTICS_LABELS.filter((label) =>
      scripts.some((script) => script.includes(label)),
    );
    if (normalized.diagnostics && carried.length < DIAGNOSTICS_LABELS.length)
      throw new Error(
        `The diagnostics bundle lacks ${JSON.stringify(DIAGNOSTICS_LABELS.filter((label) => !carried.includes(label)))}. Update DIAGNOSTICS_LABELS in tests/browser/build.mjs.`,
      );
    if (!normalized.diagnostics && carried.length)
      throw new Error(
        `The release bundle carries Diagnostics tools: ${JSON.stringify(carried)}. Keep them behind diagnosticsAvailable.`,
      );
  }
  return { config, durationMs };
}

/**
 * Resolves a verified prebuilt bundle from `bundlesDir` when `options` match a
 * manifest entry. Fails closed on missing/corrupt metadata, revision mismatch,
 * or path escape; returns `null` when `options` are not in the manifest so the
 * caller can build on demand.
 */
export async function resolvePrebuiltBundle(
  options,
  bundlesDir,
  expectedRevision = headRevision(),
) {
  const normalized = normalizeBuildOptions(options);
  const key = buildBundleKey(normalized);
  const resolvedDir = resolve(root, bundlesDir);
  const revision = (
    await readFile(join(resolvedDir, "revision"), "utf8")
  ).trim();
  if (revision !== expectedRevision) {
    throw new Error(
      `Prebuilt browser bundles revision mismatch: expected ${expectedRevision}, got ${revision}.`,
    );
  }
  const manifestRaw = await readFile(join(resolvedDir, "manifest.json"));
  const checksumLine = (await readFile(join(resolvedDir, "SHA256SUMS"), "utf8"))
    .trim()
    .split("\n")
    .find((line) => line.slice(66) === "manifest.json");
  if (!checksumLine || !/^[a-f0-9]{64} {2}manifest\.json$/.test(checksumLine)) {
    throw new Error(
      `Prebuilt browser bundles SHA256SUMS lacks manifest.json entry in ${resolvedDir}.`,
    );
  }
  const actualDigest = createHash("sha256").update(manifestRaw).digest("hex");
  if (actualDigest !== checksumLine.slice(0, 64)) {
    throw new Error(
      `Prebuilt browser bundles manifest.json digest mismatch in ${resolvedDir}.`,
    );
  }
  const manifest = JSON.parse(manifestRaw.toString("utf8"));
  if (
    manifest?.version !== 1 ||
    manifest.revision !== expectedRevision ||
    typeof manifest.bundles !== "object" ||
    manifest.bundles === null
  ) {
    throw new Error(
      `Invalid prebuilt browser bundles manifest in ${resolvedDir}.`,
    );
  }
  const entry = manifest.bundles[key];
  if (!entry) return null;
  if (typeof entry.dir !== "string" || !entry.dir) {
    throw new Error(
      `Invalid prebuilt bundle entry for key ${key} in ${resolvedDir}.`,
    );
  }
  const outDir = resolve(resolvedDir, entry.dir);
  const rel = relative(resolvedDir, outDir);
  if (!rel || rel.startsWith("..") || rel.includes("\0")) {
    throw new Error(
      `Prebuilt bundle path "${entry.dir}" escapes ${resolvedDir}.`,
    );
  }
  await access(join(outDir, "index.html"));
  return {
    config: createBuildConfig(normalized, outDir),
    durationMs: 0,
    prebuilt: true,
  };
}

// Playwright owns this worker-scoped build. Only compiled assets are shared;
// each test still owns its server, identities, relay state and browser storage.
export async function buildApp(
  {
    developmentReact,
    builderlabLogin,
    federatedIdentity,
    pluginFixtures,
    companionFixture,
    localAgentActivity,
    pairingFixture,
    startupFailureFixture,
    diagnostics,
    installOnlyRecommendations,
    relayPolicy,
    publisherCatalog,
  },
  use,
) {
  const options = {
    developmentReact,
    builderlabLogin,
    federatedIdentity,
    pluginFixtures,
    companionFixture,
    localAgentActivity,
    pairingFixture,
    startupFailureFixture,
    diagnostics,
    installOnlyRecommendations,
    relayPolicy,
    publisherCatalog,
  };
  const bundlesDir = !profiling
    ? process.env.BUZZ_BROWSER_BUNDLES_DIR
    : undefined;
  if (bundlesDir) {
    const prebuilt = await resolvePrebuiltBundle(options, bundlesDir);
    if (prebuilt) {
      await use(prebuilt);
      return;
    }
  }
  const directory = await mkdtemp(join(tmpdir(), "buzz-browser-build-"));
  try {
    const outDir = join(directory, "dist");
    const compiled = await compileAppBundle(options, outDir);
    await keepProfiledBundle(outDir);
    await use(compiled);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
