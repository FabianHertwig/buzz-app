// The credential form native opens, from production-built bytes. A fake
// native adapter stands in for Tauri's IPC; nothing here is a native capture.
import react from "@vitejs/plugin-react";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, test as base } from "./playwright-test.mjs";
import { build, preview } from "./vite-server.mjs";
import { watchPageErrors } from "./page-errors.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const vite = pathToFileURL(
  createRequire(join(root, "package.json")).resolve("vite"),
).href;

/** Builds every page with the app's own vite.config.ts, as `pnpm build` does,
 * but from an empty working directory with only PATH set: the config reads
 * BUZZ_ values and `.env.local` from the process and its cwd, so this build
 * sees none of a developer's settings. */
async function buildApp(directory, outDir) {
  const cwd = join(directory, "cwd");
  await mkdir(cwd);
  const script = `const { build } = await import(process.argv[1]);
await build({ root: process.argv[2], configFile: process.argv[3], mode: "production", envFile: false, logLevel: "error", build: { outDir: process.argv[4], emptyOutDir: true } });`;
  await promisify(execFile)(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      script,
      vite,
      root,
      join(root, "vite.config.ts"),
      outDir,
    ],
    {
      cwd,
      env: { PATH: process.env.PATH, HOME: cwd, NODE_ENV: "production" },
    },
  );
}
// Native sends this policy with the entry document; the page's own meta copy
// is the build's.
const ENTRY_POLICY = (
  await readFile(join(root, "src-tauri/secret-entry.csp"), "utf8")
).trim();
const TYPES = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".woff2": "font/woff2",
};

const test = base.extend({
  entry: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright reads a fixture's dependencies from this pattern.
    async ({}, use) => {
      const directory = await mkdtemp(join(tmpdir(), "buzz-secret-entry-"));
      try {
        const dist = join(directory, "dist");
        await buildApp(directory, dist);
        // On Linux Tauri also writes the app's broad policy into the page;
        // both apply, so the page gets only what both allow.
        const config = JSON.parse(
          await readFile(join(root, "src-tauri/tauri.conf.json"), "utf8"),
        );
        const global = `<meta http-equiv="Content-Security-Policy" content="${config.app.security.csp}">`;
        const unexpected = [];
        const server = createServer(async (request, response) => {
          const path = new URL(request.url, "http://x").pathname;
          const file = normalize(join(dist, path));
          if (!file.startsWith(dist) || path === "/") {
            unexpected.push(path);
            return response.writeHead(404).end();
          }
          try {
            let body = await readFile(file);
            const headers = {
              "content-type":
                TYPES[extname(file)] ?? "application/octet-stream",
            };
            if (path === "/secret-entry.html") {
              headers["content-security-policy"] = ENTRY_POLICY;
              body = body.toString().replace("<head>", `<head>${global}`);
            }
            response.writeHead(200, headers).end(body);
          } catch {
            unexpected.push(path);
            response.writeHead(404).end();
          }
        });
        await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
        const origin = `http://127.0.0.1:${server.address().port}`;
        await use({ url: `${origin}/secret-entry.html`, origin, unexpected });
        await new Promise((resolve) => server.close(resolve));
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
    // Builds the whole app once per worker.
    { scope: "worker", timeout: 300_000 },
  ],
});

test.use({ video: "on" });

// Stands in for native: context, then fixed answers to Save and Cancel. With
// `hold`, a save waits for `window.__release()`.
function fakeNative(
  page,
  {
    replace = false,
    refuse,
    origins = ["https://api.example.test"],
    hold,
    lost,
  } = {},
) {
  return page.addInitScript(
    ({ replace, refuse, origins, hold, lost }) => {
      window.__calls = [];
      window.__violations = [];
      document.addEventListener("securitypolicyviolation", (event) =>
        window.__violations.push(event.effectiveDirective),
      );
      window.__TAURI_INTERNALS__ = {
        invoke: async (command, args, options) => {
          // A raw body is read as it arrives, then kept so a test can see
          // the page empty it afterwards.
          if (args instanceof Uint8Array) {
            window.__bodies = [...(window.__bodies ?? []), args];
            window.__calls.push({
              command,
              raw: new TextDecoder().decode(args),
              headers: options?.headers,
            });
          } else window.__calls.push({ command, args });
          if (command === "plugin_host_secret_entry_context" && lost)
            throw lost;
          if (command === "plugin_host_secret_entry_context")
            return {
              token: "native-token",
              id: "example.keys",
              plugin: "Example keys",
              replace,
              slot: {
                id: "api",
                label: "API key",
                origins,
                header: "Authorization",
                scheme: "Bearer",
                methods: ["GET"],
                pathPrefixes: ["/v1/"],
              },
            };
          if (command === "plugin_host_secret_submit" && hold)
            await new Promise((resolve) => {
              window.__release = resolve;
            });
          if (command === "plugin_host_secret_submit" && refuse?.length)
            throw refuse.shift();
        },
      };
    },
    { replace, refuse, origins, hold, lost },
  );
}
async function openForm(page, entry, native) {
  await fakeNative(page, native);
  await page.goto(entry.url);
  await expect(
    page.getByRole("heading", { name: "Example keys" }),
  ).toBeVisible();
}
const calls = (page, command) =>
  page.evaluate(
    (command) => window.__calls.filter((call) => call.command === command),
    command,
  );

test("saves a value only through native and shows native's plugin and destinations", async ({
  page,
  entry,
}) => {
  const VALUE =
    "A credential must be 1–512 visible ASCII characters, with no spaces";
  await openForm(page, entry, {
    refuse: [VALUE],
    origins: ["https://uploads.example.test", "https://api.example.test"],
  });
  await expect(page.getByText("example.keys", { exact: true })).toBeVisible();
  await expect(
    page.getByText(
      "Sent only to https://api.example.test, https://uploads.example.test",
    ),
  ).toBeVisible();
  await expect(page.getByText("Paths starting with /v1/")).toBeHidden();
  const field = page.getByLabel("API key");
  await expect(field).toBeFocused();
  await expect(field).toHaveAttribute("type", "password");
  await expect(field).toHaveAttribute("autocomplete", "new-password");
  await page.getByText("Request details").click();
  await expect(page.getByText("GET · Paths starting with /v1/")).toBeVisible();
  await expect(page.getByText("authorization: Bearer …")).toBeVisible();

  await field.fill("has space");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("alert")).toHaveText(VALUE);
  await expect(field).toHaveValue("");
  await expect(field).toBeFocused();

  await field.fill("sk-test-123");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(field).toHaveValue("");
  // The value goes as raw bytes beside its token, never as JSON arguments,
  // and the page empties its bytes once native has answered.
  const headers = { "x-buzz-entry-token": "native-token" };
  expect(await calls(page, "plugin_host_secret_submit")).toEqual([
    { command: "plugin_host_secret_submit", raw: "has space", headers },
    { command: "plugin_host_secret_submit", raw: "sk-test-123", headers },
  ]);
  expect(
    await page.evaluate(() =>
      window.__bodies.map((body) => body.every((byte) => byte === 0)),
    ),
  ).toEqual([true, true]);
  expect(entry.unexpected).toEqual([]);
});

test("a whole paste goes to native, and the page empties it while native works", async ({
  page,
  entry,
}) => {
  await openForm(page, entry, { hold: true });
  const field = page.getByLabel("API key");
  // Longer than native accepts: native refuses it whole, never a cut-off copy.
  const pasted = "k".repeat(600);
  await field.fill(pasted);
  await page.getByRole("button", { name: "Save" }).click();
  await expect
    .poll(() => calls(page, "plugin_host_secret_submit"))
    .toEqual([
      {
        command: "plugin_host_secret_submit",
        raw: pasted,
        headers: { "x-buzz-entry-token": "native-token" },
      },
    ]);
  await expect(field).toHaveValue("");
  await expect(page.getByRole("button", { name: "Save" })).toHaveAttribute(
    "aria-busy",
    "true",
  );
  await page.evaluate(() => window.__release());
  await expect(field).toBeFocused();
});

test("a form that lost its context can still close itself", async ({
  page,
  entry,
}) => {
  await fakeNative(page, { lost: "This form is no longer open" });
  await page.goto(entry.url);
  await expect(page.getByRole("alert")).toHaveText(
    "This form is no longer open",
  );
  await page.getByRole("button", { name: "Close" }).click();
  expect(await calls(page, "plugin_host_secret_cancel")).toEqual([
    { command: "plugin_host_secret_cancel", args: {} },
  ]);
  expect(entry.unexpected).toEqual([]);
});

test("Cancel and Escape hand the form back to native without a value", async ({
  page,
  entry,
}) => {
  await openForm(page, entry, { replace: true });
  const field = page.getByLabel("API key");
  await field.fill("never-sent");
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Replace" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(field).toHaveValue("");
  await page.getByRole("button", { name: "Cancel" }).click();
  expect(await calls(page, "plugin_host_secret_cancel")).toEqual([
    { command: "plugin_host_secret_cancel", args: { token: "native-token" } },
    { command: "plugin_host_secret_cancel", args: { token: "native-token" } },
  ]);
  expect(await calls(page, "plugin_host_secret_submit")).toEqual([]);
});

// Synthetic preview: built components with fake native IPC, at native's size.
const REFUSAL =
  "A credential must be 1–512 visible ASCII characters, with no spaces";
const STRESS = [
  "https://an-unusually-long-regional-subdomain.api.example-provider.test",
  "https://uploads.example-provider.test:8443",
];
for (const colorScheme of ["light", "dark"])
  test(`keeps its actions in view in every state (${colorScheme})`, async ({
    page,
    entry,
  }, info) => {
    await page.setViewportSize({ width: 440, height: 300 });
    await page.emulateMedia({ colorScheme });
    const shot = async (name) => {
      const save = page.getByRole("button", { name: /^(Save|Replace)$/ });
      await expect(save).toBeInViewport({ ratio: 1 });
      await expect(page.getByLabel("API key")).toBeInViewport({ ratio: 1 });
      await expect(page.getByRole("button", { name: "Cancel" })).toBeInViewport(
        { ratio: 1 },
      );
      await page.screenshot({
        path: info.outputPath(`${name}-${colorScheme}.png`),
        animations: "disabled",
      });
    };

    await openForm(page, entry);
    await shot("save");
    await openForm(page, entry, { replace: true });
    await shot("replace");
    await openForm(page, entry, { refuse: [REFUSAL] });
    await page.getByLabel("API key").fill("has space");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("alert")).toHaveText(REFUSAL);
    await shot("refusal");
    await openForm(page, entry, { origins: STRESS, refuse: [REFUSAL] });
    await expect(page.getByText(STRESS[0], { exact: false })).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("alert")).toHaveText(REFUSAL);
    await page.getByRole("alert").scrollIntoViewIfNeeded();
    await expect(page.getByRole("alert")).toBeInViewport();
    await shot("stress");
  });

test("the built form loads its own bundle and can reach nothing else", async ({
  page,
  entry,
}) => {
  await openForm(page, entry);
  // The build wrote native's policy into the page, less the header-only
  // frame-ancestors, ahead of every script.
  const meta = await page.evaluate(() => {
    const policies = [
      ...document.querySelectorAll(
        'meta[http-equiv="Content-Security-Policy"]',
      ),
    ];
    const own = policies.at(-1);
    return {
      content: own?.getAttribute("content"),
      beforeScripts: [...document.querySelectorAll("script")].every(
        (script) =>
          own &&
          own.compareDocumentPosition(script) &
            Node.DOCUMENT_POSITION_FOLLOWING,
      ),
      document: document
        .querySelector('meta[name="buzz-document"]')
        ?.getAttribute("content"),
    };
  });
  expect(meta).toEqual({
    content: ENTRY_POLICY.replace(/;\s*frame-ancestors 'none'$/, ""),
    beforeScripts: true,
    document: "secret-entry",
  });
  expect(ENTRY_POLICY).toMatch(/; frame-ancestors 'none'$/);
  // Its bundled stylesheet and font loaded under the entry policy.
  await expect
    .poll(() =>
      page.evaluate(async () => {
        await document.fonts.ready;
        return [...document.fonts].some(
          (font) => font.family.includes("Inter") && font.status === "loaded",
        );
      }),
    )
    .toBe(true);
  expect(await page.evaluate(() => window.__violations)).toEqual([]);

  const port = new URL(entry.origin).port;
  const attempts = await page.evaluate(async (port) => {
    const settle = (start) =>
      new Promise((resolve) => {
        try {
          start(resolve);
        } catch {
          resolve("refused");
        }
        setTimeout(() => resolve("refused"), 2000);
      });
    const fetched = (url) =>
      fetch(url).then(
        () => "reached",
        () => "refused",
      );
    const ran = (code) => {
      try {
        return code() ? "ran" : "refused";
      } catch {
        return "refused";
      }
    };
    return {
      fetch: await fetched("/assets/"),
      remote: await fetched("https://example.org/"),
      socket: await settle((resolve) => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}/`);
        socket.onopen = () => resolve("reached");
        socket.onerror = () => resolve("refused");
      }),
      // biome-ignore lint/security/noGlobalEval: proves the form's policy refuses eval.
      eval: ran(() => eval("1") === 1),
      inline: await settle((resolve) => {
        window.__inline = () => resolve("ran");
        const script = document.createElement("script");
        script.textContent = "window.__inline()";
        document.body.append(script);
        setTimeout(() => resolve("refused"), 300);
      }),
      worker: await settle((resolve) => {
        const worker = new Worker("/assets/none.js");
        worker.onerror = () => resolve("refused");
        setTimeout(() => resolve("refused"), 300);
      }),
      frame: await settle((resolve) => {
        const frame = document.createElement("iframe");
        frame.src = "/secret-entry.html";
        frame.onload = () => {
          try {
            resolve(frame.contentDocument?.title ? "reached" : "refused");
          } catch {
            resolve("refused");
          }
        };
        document.body.append(frame);
      }),
    };
  }, port);
  expect(attempts).toEqual({
    fetch: "refused",
    remote: "refused",
    socket: "refused",
    eval: "refused",
    inline: "refused",
    worker: "refused",
    frame: "refused",
  });
  // Every refusal was the policy's, not a missing server.
  const violations = await page.evaluate(() => window.__violations);
  for (const directive of ["connect-src", "script-src", "frame-src"])
    expect(violations).toContain(directive);
  expect(entry.unexpected).toEqual([]);
});

// Settings' credential rows, from production-built bytes of a test page: the
// real rows and status adapter, with real browser input. Native IPC is faked
// at its boundary, and this isn't the full Settings page or a native capture.
const settings = test.extend({
  rows: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright reads a fixture's dependencies from this pattern.
    async ({}, use) => {
      const directory = await mkdtemp(join(tmpdir(), "buzz-credential-rows-"));
      let server;
      try {
        const config = {
          root,
          mode: "production",
          configFile: false,
          envFile: false,
          logLevel: "error",
          plugins: [react()],
          build: {
            outDir: join(directory, "dist"),
            emptyOutDir: true,
            target: "esnext",
            rollupOptions: {
              input: join(root, "tests/browser/credential-entry.html"),
            },
          },
        };
        await build(config);
        server = await preview({
          ...config,
          preview: { host: "127.0.0.1", port: 0, strictPort: true },
        });
        const { port } = server.httpServer.address();
        await use(
          `http://127.0.0.1:${port}/tests/browser/credential-entry.html`,
        );
      } finally {
        if (server)
          await new Promise((resolve) => server.httpServer.close(resolve));
        await rm(directory, { recursive: true, force: true });
      }
    },
    { scope: "worker" },
  ],
});

const OPEN = "plugin_host_secret_open_entry";
const BUSY = "Saved plugin credentials are in use";

/** Native's stand-in: a form stays open until the test settles it, unless
 * `__instant` answers at once. Status comes from `__status`, and notices
 * go to listeners as Tauri's event plugin delivers them. */
async function openSettings(
  page,
  rows,
  { mode = "light", viewer = "ready" } = {},
) {
  const errors = watchPageErrors(page);
  await page.addInitScript(() => {
    window.isTauri = true;
    window.__calls = [];
    window.__held = [];
    window.__instant = {};
    window.__status = { api: "missing", other: "saved" };
    // How many listen attempts native refuses before one succeeds.
    window.__refuseListen = Number(
      new URLSearchParams(location.search).get("refuseListen") ?? 0,
    );
    window.__unexpected = [];
    const callbacks = new Map();
    window.__listeners = new Map();
    window.__notify = (payload) => {
      for (const [id, handler] of window.__listeners)
        callbacks.get(handler)?.({
          event: "plugin-credential-status-invalidated",
          id,
          payload,
        });
    };
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
      unregisterListener: (_event, id) => window.__listeners.delete(id),
    };
    let next = 0;
    window.__TAURI_INTERNALS__ = {
      transformCallback: (callback) => {
        callbacks.set(++next, callback);
        return next;
      },
      invoke: (command, args) => {
        window.__calls.push({ command, args });
        if (command === "plugin:event|listen") {
          if (window.__refuseListen > 0) {
            window.__refuseListen -= 1;
            return Promise.reject("Buzz couldn’t listen for changes");
          }
          window.__listeners.set(++next, args.handler);
          return Promise.resolve(next);
        }
        if (command === "plugin:event|unlisten") return Promise.resolve();
        if (command === "plugin_host_secret_status")
          return Promise.resolve(window.__status[args.slot] ?? "missing");
        if (
          command === "plugin_host_secret_open_entry" ||
          command === "plugin_host_secret_clear"
        ) {
          if (command in window.__instant)
            return Promise.resolve(window.__instant[command]);
          return new Promise((resolve, reject) =>
            window.__held.push({ command, resolve, reject }),
          );
        }
        window.__unexpected.push(command);
        return Promise.reject(`Unexpected ${command}`);
      },
    };
  });
  await page.goto(`${rows}?mode=${mode}&viewer=${viewer}`);
  if (viewer === "ready") {
    await expect(
      page.getByRole("button", { name: "Set API key" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Replace Other key" }),
    ).toBeVisible();
  }
  return errors;
}
const opened = (page) =>
  page.evaluate(
    (command) =>
      window.__calls
        .filter((call) => call.command === command)
        .map((call) => call.args),
    OPEN,
  );
/** Settles the oldest open form, or held Clear, as native would. */
const settle = (page, answer) =>
  page.evaluate((answer) => {
    const form = window.__held.shift();
    if (!form) throw new Error("No form is open");
    if ("error" in answer) form.reject(answer.error);
    else form.resolve(answer.value);
  }, answer);
const target = (slot) => ({ id: "example.one", revision: "rev", slot });
const settingsRows = (page) => page.getByRole("region", { name: "Settings" });
const statusReads = (page, slot) =>
  page.evaluate(
    (slot) =>
      window.__calls.filter(
        (call) =>
          call.command === "plugin_host_secret_status" &&
          call.args.slot === slot,
      ).length,
    slot,
  );
/** Native's notice that a slot's status changed, for this plugin by default. */
const notify = (page, change = {}) =>
  page.evaluate(
    (change) =>
      window.__notify({
        scope: "slot",
        viewer: "a".repeat(64),
        id: "example.one",
        revision: "rev",
        slot: "api",
        ...change,
      }),
    change,
  );
const listeners = (page) => page.evaluate(() => window.__listeners.size);
const setStatus = (page, state) =>
  page.evaluate((state) => {
    window.__status.api = state;
  }, state);

settings(
  "Settings reads a slot again when native says it changed, wherever its form ended",
  async ({ page, rows }) => {
    const errors = await openSettings(page, rows);
    const settings = settingsRows(page);
    const set = settings.getByRole("button", { name: "Set API key" });
    const replace = settings.getByRole("button", { name: "Replace API key" });
    await expect.poll(() => listeners(page)).toBe(1);

    // Changed elsewhere: native's notice is the only thing that says so.
    await setStatus(page, "saved");
    await expect(set).toBeVisible();
    await notify(page);
    await expect(replace).toBeVisible();

    // Another identity, plugin, revision or slot reads nothing. A notice
    // for the other slot, sent after them, shows they were all handled.
    await setStatus(page, "missing");
    const api = await statusReads(page, "api");
    const other = await statusReads(page, "other");
    for (const change of [
      { viewer: "b".repeat(64) },
      { id: "example.two" },
      { revision: "old" },
      { slot: "undeclared" },
    ])
      await notify(page, change);
    await notify(page, { slot: "other" });
    await expect.poll(() => statusReads(page, "other")).toBe(other + 1);
    expect(await statusReads(page, "api")).toBe(api);
    await expect(replace).toBeVisible();
    await notify(page);
    await expect(set).toBeVisible();

    // Settings closed while its form is open: reopened, it reads the slot,
    // listens once, and hears how that form ended.
    await set.click();
    await expect.poll(() => opened(page)).toEqual([target("api")]);
    await settings.getByRole("button", { name: "Close Settings" }).click();
    await expect.poll(() => listeners(page)).toBe(0);
    await settings.getByRole("button", { name: "Open Settings" }).click();
    await expect(set).toBeEnabled();
    await expect.poll(() => listeners(page)).toBe(1);

    // That form is still open: this Settings' press only brings it forward
    // and reports nothing.
    await page.evaluate(() => {
      window.__instant.plugin_host_secret_open_entry = null;
    });
    await set.click();
    await expect.poll(() => opened(page)).toHaveLength(2);
    await expect(set).toBeEnabled();
    await expect(settings.getByText("Not set", { exact: true })).toBeVisible();
    await setStatus(page, "saved");
    await settle(page, { value: "saved" });
    await notify(page);
    await expect(replace).toBeVisible();

    // A remounted view listens once; the old view's listener is gone.
    await settings.getByRole("button", { name: "Remount Settings" }).click();
    await expect(replace).toBeVisible();
    await expect.poll(() => listeners(page)).toBe(1);
    await setStatus(page, "missing");
    await notify(page);
    await expect(set).toBeVisible();
    expect(await page.evaluate(() => window.__unexpected)).toEqual([]);
    expect(errors.unexplained()).toEqual([]);
  },
);

for (const colorScheme of ["light", "dark"]) {
  settings(
    `shows Settings' identity, listening and action failures (${colorScheme})`,
    async ({ page, rows }, testInfo) => {
      const preview = (name) =>
        settingsRows(page).screenshot({
          path: testInfo.outputPath(`settings-${name}-${colorScheme}.png`),
        });
      const errors = await openSettings(page, rows, {
        mode: colorScheme,
        viewer: "none",
      });
      const settings = settingsRows(page);
      // No identity yet: nothing is read or offered.
      await expect(
        settings.getByText("Set up your identity first"),
      ).toHaveCount(2);
      await expect(settings.getByRole("button", { name: /^Set / })).toHaveCount(
        0,
      );
      expect(await statusReads(page, "api")).toBe(0);
      await preview("identity");

      // Native refuses to listen once: Settings says so, still reads, and
      // Try again listens.
      await page.goto(
        `${rows}?mode=${colorScheme}&viewer=ready&refuseListen=1`,
      );
      const alert = settings.getByRole("alert");
      await expect(alert).toHaveText(
        "Changes from credential forms won’t show here: Buzz couldn’t listen for changes",
      );
      await expect(
        settings.getByRole("button", { name: "Set API key" }),
      ).toBeVisible();
      await preview("unobserved");
      await settings.getByRole("button", { name: "Try again" }).click();
      await expect(alert).toHaveCount(0);
      await expect.poll(() => listeners(page)).toBe(1);

      // A form's failure stays beside the status read after it.
      const set = settings.getByRole("button", { name: "Set API key" });
      // Its form stays usable while it is open, and a failure that comes
      // after Settings closed is there when Settings opens again.
      await set.click();
      await expect(set).toBeEnabled();
      await settings.getByRole("button", { name: "Close Settings" }).click();
      await settle(page, { error: BUSY });
      await settings.getByRole("button", { name: "Open Settings" }).click();
      await expect(settings.getByText(`${BUSY} · Not set`)).toBeVisible();
      await expect(set).toBeEnabled();
      await preview("action-error");

      // A Clear whose answer came too late says so; its worker's notice,
      // once it really ends, shows what happened.
      const LATE =
        "Buzz couldn't confirm the result in time; check the credential's status";
      await settings.getByRole("button", { name: "Clear Other key" }).click();
      await settle(page, { error: LATE });
      await expect(settings.getByText(`${LATE} · Saved`)).toBeVisible();
      await page.evaluate(() => {
        window.__status.other = "missing";
      });
      await notify(page, { slot: "other" });
      await expect(settings.getByText(`${LATE} · Not set`)).toBeVisible();
      expect(await page.evaluate(() => window.__unexpected)).toEqual([]);
      expect(errors.unexplained()).toEqual([]);
    },
  );
}
