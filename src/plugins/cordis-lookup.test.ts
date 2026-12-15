import { Context } from "@deepseek-ai/cordis";
import { afterEach, beforeEach, expect, it } from "vitest";

type Consumer = Context & {
  lookupService: { value: string };
  lookupAccessor: string;
};

let root: Context;
beforeEach(() => {
  root = new Context();
});
afterEach(async () => {
  await root.fiber.dispose();
});

function consumer(scope: Context, inject: string[] = []) {
  return new Promise<Consumer>((resolve) => {
    scope.plugin({ inject, apply: (ctx: Context) => resolve(ctx as Consumer) });
  });
}

it("resolves a service within its scope and rejects it after provider disposal", async () => {
  const outer = root.plugin((ctx) => {
    ctx.provide("lookupService", { value: "outer" });
  });
  const scope = root.isolate("lookupService");
  const inner = scope.plugin((ctx) => {
    ctx.provide("lookupService", { value: "inner" });
  });
  const outerCtx = await consumer(root, ["lookupService"]);
  const innerCtx = await consumer(scope, ["lookupService"]);

  expect(outerCtx.lookupService.value).toBe("outer");
  expect(innerCtx.lookupService.value).toBe("inner");
  await inner.dispose();
  expect(() => innerCtx.lookupService).toThrow(
    'cannot get required service "lookupService" in inactive context',
  );
  expect(outerCtx.lookupService.value).toBe("outer");
  await outer.dispose();
});

it("reports the calling frame for a missing service", async () => {
  const ctx = await consumer(root);
  try {
    void ctx.lookupService;
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    expect(
      String((error as Error).stack)
        .split("\n")
        .slice(0, 2),
    ).toEqual([
      'Error: cannot get property "lookupService" without inject',
      expect.stringContaining("cordis-lookup.test.ts"),
    ]);
    return;
  }
  throw new Error("expected the missing service to throw");
});

it("passes the lookup Error to a registered accessor", async () => {
  root.accessor("lookupAccessor", {
    get(_receiver, error) {
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toBe(
        'cannot get property "lookupAccessor" without inject',
      );
      return "computed";
    },
  });
  expect((await consumer(root)).lookupAccessor).toBe("computed");
});

it("lets internal/get listeners override the value and throw the supplied Error", async () => {
  root.provide("lookupService", { value: "original" });
  const ctx = await consumer(root, ["lookupService"]);
  const override = root.on("internal/get", (_ctx, name, error, next) => {
    if (name !== "lookupService") return next();
    expect(error).toBeInstanceOf(Error);
    return { value: "override" };
  });
  expect(ctx.lookupService.value).toBe("override");
  override();
  expect(ctx.lookupService.value).toBe("original");

  let suppliedError: Error | undefined;
  root.on("internal/get", (_ctx, name, error, next) => {
    if (name !== "lookupService") return next();
    suppliedError = error;
    throw error;
  });
  try {
    void ctx.lookupService;
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    expect(error).toBe(suppliedError);
    return;
  }
  throw new Error("expected the listener to throw");
});

it("propagates the original service error without retrying the read", async () => {
  const failure = new Error("service unavailable");
  let firstRead = true;
  root.provide(
    "lookupService",
    new Proxy(
      { value: "recovered" },
      {
        getOwnPropertyDescriptor(target, key) {
          if (firstRead) {
            firstRead = false;
            throw failure;
          }
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
      },
    ),
  );
  const ctx = await consumer(root, ["lookupService"]);
  expect(() => ctx.lookupService).toThrow(failure);
  expect(ctx.lookupService.value).toBe("recovered");
});
