import { expect, it } from "vitest";
import { Context } from "@deepseek-ai/cordis";
import { WorkflowPageViewsService } from "./page-views";

it("refuses an invalid view or a repeated id, and drops a view with its plugin", async () => {
  const root = new Context();
  root.provide("pluginStatus", {
    isActive: () => true,
    subscribe: () => () => {},
  });
  const views = new WorkflowPageViewsService(root);
  const fiber = root
    .extend({ pluginOwner: { id: "example.calendar", revision: "one" } })
    .plugin((ctx: Context) => {
      const view = { id: "month", title: "Calendar", component: () => null };
      for (const invalid of [
        { ...view, id: "Bad Id" },
        { ...view, title: " " },
        { ...view, component: "p" },
        { ...view, pageBadge: 3 },
      ])
        expect(() =>
          ctx.workflowPageViews?.register(invalid as never),
        ).toThrow();
      ctx.workflowPageViews?.register(view);
      expect(() => ctx.workflowPageViews?.register(view)).toThrow();
    });
  await fiber.await();
  expect(views.snapshot().map((view) => view.key)).toEqual([
    "example.calendar/month",
  ]);
  await fiber.dispose();
  expect(views.snapshot()).toEqual([]);
  await root.fiber.dispose();
});
