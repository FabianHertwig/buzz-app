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

export async function provideIsolatedRuntime(root: Context) {
  if (!isTauri() || location.protocol !== "tauri:") return;
  const page = await withTimeout(
    invoke<string>("isolated_probe"),
    unavailable,
    1750,
  ).catch(() => undefined);
  if (!page || root.fiber.uid === null) return;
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
      let job: string | undefined;
      let retry: ReturnType<typeof setTimeout> | undefined;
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
        clearTimeout(retry);
        if (job) cancel(job);
        rejectPending?.(new Error(unavailable));
        if (lost) {
          try {
            onLoss();
          } catch {
            /* Another session must still be revoked. */
          }
        }
      }

      async function execute(bytes: Uint8Array) {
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
        for (let attempt = 0; attempt <= 22 && !closed; attempt++) {
          id = await invoke<string | null>("isolated_begin", { page });
          if (id !== null || closed) break;
          await new Promise<void>((resolve) => {
            retry = setTimeout(resolve, 50);
          });
        }
        if (!id) throw new Error(unavailable);
        if (closed) {
          cancel(id);
          throw new Error(unavailable);
        }
        job = id;
        const response = await invoke<ArrayBuffer>("isolated_render", frame, {
          headers: { "x-buzz-job": id },
        });
        if (
          closed ||
          !(response instanceof ArrayBuffer) ||
          !pluginCallerActive(ctx)
        )
          throw new Error(unavailable);
        const result = new Uint8Array(response);
        check(result, true);
        return result;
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
              Promise.race([execute(bytes), stopped]),
              unavailable,
              1800,
            );
            if (closed) throw new Error(unavailable);
            return result;
          } catch {
            close(true);
            throw new Error(unavailable);
          } finally {
            job = undefined;
            rejectPending = undefined;
          }
        },
        dispose: () => close(false),
      };
    }
  }
  new Desktop();
}
