import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export function hasAncestorNodeModules(dir) {
  let current = resolve(dir);
  for (;;) {
    const parent = dirname(current);
    if (parent === current) return false;
    if (existsSync(join(parent, "node_modules"))) return true;
    current = parent;
  }
}

function rewriteArgs(args, prefixes, target) {
  return args.map((arg) => {
    for (const prefix of prefixes) {
      if (arg === prefix) return target;
      if (arg.startsWith(`${prefix}${sep}`))
        return `${target}${arg.slice(prefix.length)}`;
    }
    return arg;
  });
}

export function runTsc(args, options = {}) {
  const {
    cwd = process.cwd(),
    env = process.env,
    stdio = "inherit",
    encoding,
  } = options;
  const root = resolve(cwd);
  const spawnOptions = {
    cwd: root,
    env,
    stdio,
    ...(encoding === undefined ? {} : { encoding }),
  };

  if (process.platform === "win32" || !hasAncestorNodeModules(root)) {
    return spawnSync(
      process.execPath,
      [join(root, "node_modules/typescript/bin/tsc"), ...args],
      spawnOptions,
    );
  }

  const scratch = mkdtempSync(join(realpathSync(tmpdir()), "buzz-tsc-"));
  try {
    const link = join(scratch, basename(root));
    symlinkSync(root, link, "dir");
    const realRoot = realpathSync(root);
    const prefixes = realRoot === root ? [root] : [root, realRoot];
    const isolatedArgs = rewriteArgs(args, prefixes, link);
    return spawnSync(
      process.execPath,
      [join(link, "node_modules/typescript/bin/tsc"), ...isolatedArgs],
      {
        ...spawnOptions,
        cwd: link,
        env: { ...env, PWD: link },
      },
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const result = runTsc(process.argv.slice(2));
  if (result.error) console.error(result.error.message);
  process.exit(result.status ?? 1);
}
