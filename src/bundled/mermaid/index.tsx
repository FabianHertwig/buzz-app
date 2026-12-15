import type { PluginModule } from "../../plugins/api";
import { MermaidDiagram } from "./MermaidDiagram";
import { MermaidExpand } from "./MermaidExpand";
import { mermaidValidator } from "./validate";

export const inject = ["conversation"];
export const apply: PluginModule["apply"] = (ctx) => {
  ctx.conversation.registerCodeBlock({
    id: mermaidValidator.id,
    title: mermaidValidator.title,
    matches: mermaidValidator.matches,
    component: MermaidDiagram,
    action: MermaidExpand,
  });
};
