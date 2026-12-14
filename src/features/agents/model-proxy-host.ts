import type { Context } from "@deepseek-ai/cordis";
import type { ModelProxyScope } from "./model-proxy";

/** One listener per upstream and agent scope for the harness's entire activation, independent of
 * transform plugins. A later turn can retry a failed listener opening. */
export function modelProxyEndpoints(ctx: Context, harness: string) {
  const listeners = new Map<string, Promise<string>>();
  const endpoint = (
    upstream: string,
    scope: ModelProxyScope = {},
  ): Promise<string> => {
    const key = JSON.stringify([upstream, scope.community, scope.agentKey]);
    let opening = listeners.get(key);
    if (!opening) {
      const serve = ctx.host.serveModelProxy?.bind(ctx.host);
      if (!serve) throw new Error("This Buzz host cannot serve model proxies");
      const pending = serve(upstream, (request) =>
        ctx.agents.dispatchModelProxy(harness, { ...request, ...scope }),
      ).then((server) => {
        void server.closed?.then(forget);
        return server.url;
      });
      function forget() {
        if (listeners.get(key) === pending) listeners.delete(key);
      }
      listeners.set(key, pending);
      void pending.catch(forget);
      opening = pending;
    }
    return opening;
  };
  return Object.assign(endpoint, {
    async scoped(
      upstream: string,
      scope: ModelProxyScope,
      catalog: () => Promise<readonly unknown[] | undefined>,
    ) {
      const serve = ctx.host.serveModelProxy?.bind(ctx.host);
      if (!serve) throw new Error("This Buzz host cannot serve model proxies");
      return serve(upstream, async ({ path, body }) => {
        const mcpTools = await catalog().catch(() => undefined);
        return ctx.agents.dispatchModelProxy(harness, {
          path,
          body,
          ...scope,
          ...(mcpTools ? { mcpTools } : {}),
        });
      });
    },
    active: (scope?: ModelProxyScope) =>
      ctx.agents.hasModelProxy?.(harness, scope) === true,
  });
}
