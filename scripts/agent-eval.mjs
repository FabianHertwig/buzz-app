import { fork } from "node:child_process";
import { once } from "node:events";
import process from "node:process";
import { fileURLToPath } from "node:url";

const cases = new Map([
  [
    "codex-tools",
    {
      entry: "../src/bundled/codex/live.mjs",
      env: { BUZZ_CODEX_TOOLS_ONLY: "1" },
    },
  ],
]);

const [name, ...extra] = process.argv.slice(2);
const scenario = cases.get(name);
if (name === "--list" && !extra.length) {
  for (const name of cases.keys()) console.log(name);
} else if (!scenario || extra.length) {
  console.error("Usage: node scripts/agent-eval.mjs --list | <case>");
  process.exitCode = 2;
} else {
  const started = performance.now();
  const child = fork(fileURLToPath(new URL(scenario.entry, import.meta.url)), {
    env: { ...process.env, ...scenario.env },
    stdio: ["ignore", "pipe", "inherit", "ipc"],
  });
  child.stdout.pipe(process.stderr);
  let model;
  child.on("message", (message) => {
    if (typeof message?.model === "string") model = message.model;
  });
  let exitCode = null;
  let signal = null;
  try {
    [exitCode, signal] = await once(child, "close");
  } catch (error) {
    console.error(error);
  }
  console.log(
    JSON.stringify({
      case: name,
      model,
      status: exitCode === 0 ? "pass" : "fail",
      durationMs: Math.round(performance.now() - started),
      exitCode,
      signal,
    }),
  );
  process.exitCode = exitCode === 0 ? 0 : 1;
}
