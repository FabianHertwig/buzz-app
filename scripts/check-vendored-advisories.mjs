// cargo-deny matches advisories only to registry crates, so it never checks the
// path-patched vendor/crypto_box. Check the crates.io release it was copied from
// instead: vendor/crypto_box-advisories locks exactly that release, and any
// cargo-deny error about crypto_box itself fails. The fixture's other crates are
// never built; `cargo-deny check` on the workspace covers the real graph.
// Remove this script, its CI step and the fixture together with vendor/crypto_box;
// the check fails once Cargo.lock stops using the vendored copy. It also pins the
// git tree of vendor/crypto_box, so editing it means updating VENDORED_TREE here.
// Extra arguments go to `cargo-deny check`, e.g. --disable-fetch.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const VENDORED = "crypto_box";
const VERSION = "0.9.1";
const VENDORED_TREE = "e0d8c9145af72cd7e703b9f57afc8641bb0ee90d";

function fail(heading, lines = []) {
  console.error(heading);
  for (const line of lines) console.error(`  ${line}`);
  process.exit(1);
}

const patched = readFileSync("Cargo.lock", "utf8")
  .split("[[package]]")
  .some(
    (entry) =>
      entry.includes(`name = "${VENDORED}"\n`) &&
      entry.includes(`version = "${VERSION}"\n`) &&
      !entry.includes("source = "),
  );
if (!patched)
  fail(
    `Cargo.lock no longer uses vendor/${VENDORED} ${VERSION}; remove the patch and this check.`,
  );

// Git tree of vendor/crypto_box: the release plus its one manifest change. The
// fixture checks that release, so any other edit there must fail here.
const tree = spawnSync("git", ["rev-parse", `HEAD:vendor/${VENDORED}`], {
  encoding: "utf8",
});
if (tree.error) throw tree.error;
if (tree.status !== 0 || tree.stdout.trim() !== VENDORED_TREE)
  fail(
    `vendor/${VENDORED} no longer matches the ${VENDORED} ${VERSION} release the fixture checks (tree ${tree.stdout.trim() || tree.stderr.trim()}).`,
  );

const deny = spawnSync(
  "./bin/cargo-deny",
  [
    "--manifest-path",
    "vendor/crypto_box-advisories/Cargo.toml",
    "--locked",
    "--format",
    "json",
    "--config",
    "deny.toml",
    "check",
    ...process.argv.slice(2),
    "advisories",
  ],
  { encoding: "utf8", stdio: ["ignore", "inherit", "pipe"] },
);
if (deny.error) throw deny.error;

// Tolerate errors only when cargo-deny finished and named a crate other than
// crypto_box for each of them. Anything it could not attribute fails closed.
const vendored = [];
const unexpected = [];
let errors = 0;
let summary;
for (const line of deny.stderr.split("\n")) {
  if (!line.trim()) continue;
  let entry;
  try {
    entry = JSON.parse(line);
  } catch {
    unexpected.push(line);
    continue;
  }
  const fields = entry.fields ?? {};
  if (entry.type === "summary") summary = fields.advisories;
  const named = (fields.graphs ?? []).some(
    (graph) => graph.Krate?.name === VENDORED,
  );
  if (
    entry.type === "diagnostic" &&
    fields.severity !== "error" &&
    (named || fields.advisory?.package === VENDORED)
  )
    console.error(`${VENDORED} ${fields.severity}: ${fields.message}`);
  if (entry.type === "log" && fields.level === "ERROR")
    unexpected.push(fields.message);
  if (entry.type !== "diagnostic" || fields.severity !== "error") continue;
  errors += 1;
  const crates = (fields.graphs ?? []).map((graph) => graph.Krate?.name);
  const id = fields.advisory?.id ? `${fields.advisory.id} ` : "";
  const message = `${fields.code ?? "error"}: ${id}${fields.message}`;
  if (crates.includes(VENDORED) || fields.advisory?.package === VENDORED)
    vendored.push(message);
  else if (crates.length === 0 || !crates.every(Boolean))
    unexpected.push(message);
}

if (vendored.length > 0)
  fail(`Advisories for the vendored ${VENDORED} release:`, vendored);
const finished =
  (deny.status === 0 && errors === 0) || (deny.status === 1 && errors > 0);
if (!finished || summary?.errors !== errors || unexpected.length > 0)
  fail(
    `cargo-deny did not finish checking the ${VENDORED} fixture (exit ${deny.status ?? deny.signal}):`,
    unexpected,
  );
console.log(`vendored ${VENDORED}: no denied advisories`);
