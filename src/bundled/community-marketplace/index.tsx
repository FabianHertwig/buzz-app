import type { Context } from "@deepseek-ai/cordis";
import { pluginsCapability } from "./install";
import { styles } from "./styles";
import { createViews, PAGE_ID } from "./view";

export const inject = ["react", "pages", "navigation", "host"];

export function apply(ctx: Context) {
  ctx.effect(() => {
    const style = document.createElement("style");
    style.dataset.plugin = "buzz.community-marketplace";
    style.textContent = styles;
    document.head.append(style);
    return () => style.remove();
  });

  const MarketplacePage = createViews(ctx, pluginsCapability(ctx));
  ctx.pages.register({
    id: PAGE_ID,
    title: "Community Marketplace",
    layout: "workspace",
    primary: true,
    placement: "topbar",
    route: {
      version: 1,
      validate: (params) =>
        !!params &&
        typeof params === "object" &&
        !Array.isArray(params) &&
        typeof (params as { slug?: unknown }).slug === "string" &&
        /^[a-z0-9-]{1,120}$/.test((params as { slug: string }).slug),
    },
    component: MarketplacePage,
  });
}
