import { Service, type Context } from "@deepseek-ai/cordis";
import { invoke, isTauri } from "@tauri-apps/api/core";
import type { IsolatedRuntime, IsolatedSession } from "./isolated-runtime";
import { isIssuedOwner } from "./provenance";
import { pluginCallerActive } from "./status";
import { withTimeout } from "./timeout";

const limit = 256 * 1024;
const unavailable = "Isolated execution unavailable";

function check(bytes: Uint8Array, json: boolean) {
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > limit)
    throw new Error(unavailable);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (json) JSON.parse(text);
}

function cancel(id: string) {
  void invoke("isolated_cancel", { id }).catch(() => {});
}

function pause(signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const retry = setTimeout(done, 50);
    function done() {
      clearTimeout(retry);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

async function execute(
  page: string,
  source: Uint8Array,
  bytes: Uint8Array,
  signal: AbortSignal,
) {
  check(bytes, true);
  const frame = new Uint8Array(8 + source.length + bytes.length);
  const lengths = new DataView(frame.buffer);
  lengths.setUint32(0, source.length);
  frame.set(source, 4);
  lengths.setUint32(4 + source.length, bytes.length);
  frame.set(bytes, 8 + source.length);
  // Keep just this frame while native capacity is busy. A consumer
  // can coalesce newer snapshots until render settles. No native queue.
  let id: string | null = null;
  for (let attempt = 0; attempt <= 22 && !signal.aborted; attempt++) {
    id = await invoke<string | null>("isolated_begin", { page });
    if (id !== null || signal.aborted) break;
    await pause(signal);
  }
  if (!id) throw new Error(unavailable);
  if (signal.aborted) {
    cancel(id);
    throw new Error(unavailable);
  }
  const stop = cancel.bind(null, id);
  signal.addEventListener("abort", stop, { once: true });
  try {
    const response = await invoke<ArrayBuffer>("isolated_render", frame, {
      headers: { "x-buzz-job": id },
    });
    if (signal.aborted || !(response instanceof ArrayBuffer))
      throw new Error(unavailable);
    const result = new Uint8Array(response);
    check(result, true);
    return result;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

export async function provideIsolatedRuntime(root: Context) {
  if (!isTauri() || location.protocol !== "tauri:") return;
  // Exercise the same raw IPC, job header and reply path as a real render.
  const probe = new AbortController();
  async function verify() {
    const page = await invoke<string>("isolated_page");
    const encoder = new TextEncoder();
    const result = await execute(
      page,
      encoder.encode("function render(s){return s}"),
      encoder.encode("42"),
      probe.signal,
    );
    if (new TextDecoder().decode(result) !== "42") return;
    return page;
  }
  const verified = await withTimeout(verify(), unavailable, 1750)
    .catch(() => undefined)
    .finally(() => probe.abort());
  if (!verified || root.fiber.uid === null) return;
  const page = verified;
  let sessions = 0;
  const starts: number[] = [];

  class Desktop extends Service implements IsolatedRuntime {
    readonly protocol = "genui.layout.v1";
    constructor() {
      super(root, "isolatedRuntime");
    }
    open({
      protocol,
      bundle,
      onLoss,
    }: Parameters<IsolatedRuntime["open"]>[0]): IsolatedSession {
      const ctx = this.ctx;
      const status = ctx.reflect.get("pluginStatus");
      const now = performance.now();
      while (starts[0] !== undefined && now - starts[0] >= 1000) starts.shift();
      if (
        !status ||
        !isIssuedOwner(ctx.pluginOwner) ||
        !pluginCallerActive(ctx) ||
        protocol !== this.protocol ||
        typeof onLoss !== "function" ||
        sessions >= 8 ||
        starts.length >= 16
      )
        throw new Error(unavailable);
      starts.push(now);
      check(bundle, false);
      const source = new Uint8Array(bundle);
      let closed = false;
      const controller = new AbortController();
      let rejectPending: ((error: Error) => void) | undefined;

      const release = ctx.effect(() => () => close(true));
      const unsubscribe = status.subscribe(() => {
        if (!pluginCallerActive(ctx)) close(true);
      });
      sessions++;

      function close(lost: boolean) {
        if (closed) return;
        closed = true;
        sessions--;
        unsubscribe();
        release();
        controller.abort();
        rejectPending?.(new Error(unavailable));
        if (lost) {
          try {
            onLoss();
          } catch {
            /* Another session must still be revoked. */
          }
        }
      }

      return {
        async render(bytes) {
          if (closed || rejectPending || !pluginCallerActive(ctx)) {
            close(true);
            throw new Error(unavailable);
          }
          const stopped = new Promise<never>((_, reject) => {
            rejectPending = reject;
          });
          try {
            const result = await withTimeout(
              Promise.race([
                execute(page, source, bytes, controller.signal),
                stopped,
              ]),
              unavailable,
              1800,
            );
            if (closed || !pluginCallerActive(ctx))
              throw new Error(unavailable);
            return result;
          } catch {
            close(true);
            throw new Error(unavailable);
          } finally {
            rejectPending = undefined;
          }
        },
        dispose: () => close(false),
      };
    }
  }
  new Desktop();
}
