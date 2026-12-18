import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { hasAncestorNodeModules, runTsc } from "./run-tsc.mjs";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const repoTypescript = join(repoRoot, "node_modules/typescript");
const repoTsconfig = JSON.parse(
  readFileSync(join(repoRoot, "tsconfig.json"), "utf8"),
);

function writeJson(file, value) {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function createNestedFixture() {
  const base = mkdtempSync(join(realpathSync(tmpdir()), "buzz-run-tsc-"));
  const parent = join(base, "parent");
  const nested = join(parent, ".worktrees/feature");

  mkdirSync(join(parent, "node_modules/fake-icons"), { recursive: true });
  mkdirSync(join(parent, "node_modules/@types/react"), { recursive: true });
  writeJson(join(parent, "node_modules/@types/react/package.json"), {
    name: "@types/react",
    version: "19.3.3",
    types: "index.d.ts",
  });
  writeFileSync(
    join(parent, "node_modules/@types/react/index.d.ts"),
    [
      "declare const BRAND: unique symbol;",
      "export interface ElementRef { readonly [BRAND]: 'parent'; }",
      "export type Icon = (ref: ElementRef) => void;",
      "",
    ].join("\n"),
  );
  writeJson(join(parent, "node_modules/fake-icons/package.json"), {
    name: "fake-icons",
    version: "2.0.0",
    exports: {
      "./icons/*.mjs": { types: "./icon.d.mts", import: "./icons/*.mjs" },
    },
  });
  writeFileSync(
    join(parent, "node_modules/fake-icons/icon.d.mts"),
    [
      "import type { Icon } from 'react';",
      "declare const icon: Icon;",
      "export default icon;",
      "",
    ].join("\n"),
  );

  mkdirSync(join(nested, "node_modules/fake-icons/icons"), { recursive: true });
  mkdirSync(join(nested, "node_modules/@types/react"), { recursive: true });
  symlinkSync(
    repoTypescript,
    join(nested, "node_modules/typescript"),
    process.platform === "win32" ? "junction" : "dir",
  );
  writeJson(join(nested, "node_modules/@types/react/package.json"), {
    name: "@types/react",
    version: "19.2.18",
    types: "index.d.ts",
  });
  writeFileSync(
    join(nested, "node_modules/@types/react/index.d.ts"),
    [
      "declare const BRAND: unique symbol;",
      "export interface ElementRef { readonly [BRAND]: 'worktree'; }",
      "export type Icon = (ref: ElementRef) => void;",
      "",
    ].join("\n"),
  );
  writeJson(join(nested, "node_modules/fake-icons/package.json"), {
    name: "fake-icons",
    version: "1.0.0",
    types: "index.d.ts",
  });
  writeFileSync(
    join(nested, "node_modules/fake-icons/index.d.ts"),
    "export type { Icon } from 'react';\n",
  );
  writeFileSync(
    join(nested, "node_modules/fake-icons/icons/menu.mjs"),
    "export default function menu() {}\n",
  );
  writeJson(join(nested, "tsconfig.json"), {
    compilerOptions: {
      target: "ES2022",
      module: "ESNext",
      moduleResolution: "Bundler",
      strict: true,
      skipLibCheck: true,
      noEmit: true,
      typeRoots: repoTsconfig.compilerOptions.typeRoots,
      types: [],
    },
    include: ["ambient.d.ts", "index.ts"],
  });
  writeFileSync(
    join(nested, "ambient.d.ts"),
    [
      "declare module 'fake-icons/icons/*' {",
      "  import type { Icon } from 'fake-icons';",
      "  const icon: Icon;",
      "  export default icon;",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(nested, "index.ts"),
    [
      "import type { Icon } from 'react';",
      "import menu from 'fake-icons/icons/menu.mjs';",
      "function register(icon: Icon) { return icon; }",
      "export const registered = register(menu);",
      "",
    ].join("\n"),
  );

  return { base, parent, nested };
}

it("detects when a directory sits beneath an ancestor node_modules", () => {
  const base = mkdtempSync(join(realpathSync(tmpdir()), "buzz-ancestor-nm-"));
  try {
    const nested = join(base, "repo/.worktrees/branch");
    mkdirSync(nested, { recursive: true });
    expect(hasAncestorNodeModules(nested)).toBe(false);
    mkdirSync(join(base, "repo/node_modules"), { recursive: true });
    expect(hasAncestorNodeModules(nested)).toBe(true);
    expect(hasAncestorNodeModules(join(base, "repo"))).toBe(false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32")(
  "isolates nested worktree typechecks from conflicting parent node_modules",
  () => {
    const { base, parent, nested } = createNestedFixture();
    try {
      const raw = spawnSync(
        process.execPath,
        [join(nested, "node_modules/typescript/bin/tsc"), "--noEmit"],
        { cwd: nested, encoding: "utf8" },
      );
      expect(raw.status).not.toBe(0);
      expect(raw.stdout + raw.stderr).toContain(
        join(parent, "node_modules/@types/react"),
      );

      const isolated = runTsc(["--noEmit", "--listFiles"], {
        cwd: nested,
        stdio: "pipe",
        encoding: "utf8",
      });
      expect(isolated.status).toBe(0);
      const parentNodeModules = `${join(parent, "node_modules")}/`;
      const files = isolated.stdout.trim().split("\n").filter(Boolean);
      expect(
        files.filter((file) => file.startsWith(parentNodeModules)),
      ).toEqual([]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  },
);

it("stops tsconfig typeRoots from walking up into parent node_modules/@types", () => {
  const { base, parent, nested } = createNestedFixture();
  try {
    mkdirSync(join(parent, "node_modules/@types/parent-only-global"), {
      recursive: true,
    });
    writeJson(
      join(parent, "node_modules/@types/parent-only-global/package.json"),
      { name: "@types/parent-only-global", version: "1.0.0" },
    );
    writeFileSync(
      join(parent, "node_modules/@types/parent-only-global/index.d.ts"),
      "declare const PARENT_ONLY_GLOBAL: string;\n",
    );
    writeFileSync(
      join(nested, "index.ts"),
      "export const value: string = PARENT_ONLY_GLOBAL;\n",
    );

    writeJson(join(nested, "tsconfig.json"), {
      compilerOptions: {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "Bundler",
        strict: true,
        noEmit: true,
        types: ["parent-only-global"],
      },
      include: ["index.ts"],
    });
    const withoutTypeRoots = spawnSync(
      process.execPath,
      [join(nested, "node_modules/typescript/bin/tsc"), "--noEmit"],
      { cwd: nested, encoding: "utf8" },
    );
    expect(withoutTypeRoots.status).toBe(0);

    writeJson(join(nested, "tsconfig.json"), {
      compilerOptions: {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "Bundler",
        strict: true,
        noEmit: true,
        typeRoots: repoTsconfig.compilerOptions.typeRoots,
        types: ["parent-only-global"],
      },
      include: ["index.ts"],
    });
    const withTypeRoots = spawnSync(
      process.execPath,
      [join(nested, "node_modules/typescript/bin/tsc"), "--noEmit"],
      { cwd: nested, encoding: "utf8" },
    );
    expect(withTypeRoots.status).not.toBe(0);
    expect(withTypeRoots.stdout + withTypeRoots.stderr).toContain("TS2688");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

it("reports relative error paths and removes its temp link after a failing check", () => {
  const { base, nested } = createNestedFixture();
  try {
    writeFileSync(
      join(nested, "index.ts"),
      "export const bad: number = 'not-a-number';\n",
    );
    const tmpRoot = realpathSync(tmpdir());
    const before = new Set(
      readdirSync(tmpRoot).filter((name) => name.startsWith("buzz-tsc-")),
    );

    const failed = runTsc(["--noEmit"], {
      cwd: nested,
      stdio: "pipe",
      encoding: "utf8",
    });
    expect(failed.status).not.toBe(0);
    expect(failed.stdout + failed.stderr).toMatch(/^index\.ts\(1,14\):/m);

    const after = readdirSync(tmpRoot).filter(
      (name) => name.startsWith("buzz-tsc-") && !before.has(name),
    );
    expect(after).toEqual([]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
