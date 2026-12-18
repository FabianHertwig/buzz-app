import type { PluginModule } from "../plugins/api";
import { hostOnlyComponent } from "../plugins/provenance";
import { PluginRequestCard } from "./PluginRequestCard";

export const inject = [
  "conversation",
  "relay",
  "pluginManagement",
  "pluginReviewHold",
];
export const apply: PluginModule["apply"] = (ctx) => {
  const authorizeGit = async (repository: string) => {
    const connection = ctx.relay.snapshot();
    return connection.status === "ready"
      ? ((await connection.session.authorizeGit?.(repository)) ?? null)
      : null;
  };
  const plugins = ctx.pluginManagement.manager();
  const holdReview = () => ctx.pluginReviewHold.hold();
  ctx.conversation.registerMessage({
    id: "plugin-request",
    title: "Plugin request",
    matches: (message) => !!message.pluginRequest,
    // Called, not rendered, so the renderer's own props hold only `message`;
    // plugins can't read this renderer's component.
    component: hostOnlyComponent(({ message }) =>
      PluginRequestCard({ message, plugins, authorizeGit, holdReview }),
    ),
  });
};
