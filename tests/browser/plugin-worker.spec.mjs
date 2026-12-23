import { readFile } from "node:fs/promises";
import { expect, test } from "./playwright-test.mjs";

const workerSource = `
self.onmessage = ({ data }) => self.postMessage({ received: data });
`;

const pluginSource = `
export async function run(source, type, payload) {
  const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
  try {
    const worker = new Worker(url, { type });
    try {
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("No reply from plugin worker")), 5000);
        worker.onmessage = ({ data }) => {
          clearTimeout(timer);
          resolve(data);
        };
        worker.onerror = ({ message }) => {
          clearTimeout(timer);
          reject(new Error(message || "Plugin worker failed to start"));
        };
        worker.postMessage(payload);
      });
    } finally {
      worker.terminate();
    }
  } finally {
    URL.revokeObjectURL(url);
  }
}
`;

for (const type of ["classic", "module"]) {
  test(`a plugin runs a ${type} blob worker under the packaged CSP`, async ({
    page,
  }) => {
    const config = JSON.parse(
      await readFile(
        new URL("../../src-tauri/tauri.conf.json", import.meta.url),
        "utf8",
      ),
    );
    const csp = config.app.security.csp;
    expect(csp).toBeTruthy();
    const origin = "http://127.0.0.1";
    await page.route(`${origin}/`, (route) =>
      route.fulfill({
        contentType: "text/html",
        headers: { "content-security-policy": csp },
        body: "<!doctype html><title>Plugin worker</title>",
      }),
    );
    await page.goto(origin);

    const payload = { value: 42 };
    // The host imports non-bundled plugins as blob modules in the page realm.
    const reply = await page.evaluate(
      async ({ pluginSource, workerSource, type, payload }) => {
        const url = URL.createObjectURL(
          new Blob([pluginSource], { type: "text/javascript" }),
        );
        try {
          const plugin = await import(url);
          return await plugin.run(workerSource, type, payload);
        } finally {
          URL.revokeObjectURL(url);
        }
      },
      { pluginSource, workerSource, type, payload },
    );
    expect(reply).toEqual({ received: payload });
  });
}
