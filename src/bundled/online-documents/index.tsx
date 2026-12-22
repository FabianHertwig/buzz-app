import { openLinksInBrowser } from "../../features/browser/link-preference";
import type { PluginModule } from "../../plugins/api";
import { openGitHubLinksInBuzz } from "../github/link-preference";
import { OnlineDocumentView } from "./OnlineDocumentView";
import { onlineDocument } from "./online-document";

const DEFAULT_ORDER = 50;
const GITHUB_MARKDOWN_ORDER = -1;
const MAX_EDITED_VIEWS = 64;

export const inject = ["panels", "browser"];

export const apply: PluginModule["apply"] = (ctx) => {
  if (!ctx.browser.available) return;
  const View = ctx.browser.View;
  const edited = new Set<string>();
  const markEdited = (viewUrl: string) => {
    edited.delete(viewUrl);
    if (edited.size >= MAX_EDITED_VIEWS) {
      const oldest = edited.values().next().value;
      if (oldest !== undefined) edited.delete(oldest);
    }
    edited.add(viewUrl);
  };
  ctx.panels.register({
    id: "online-document",
    title: "Online document",
    order: (target) =>
      onlineDocument(target)?.service === "github"
        ? GITHUB_MARKDOWN_ORDER
        : DEFAULT_ORDER,
    inline: false,
    matches: (target) => {
      if (openLinksInBrowser()) return false;
      const doc = onlineDocument(target);
      if (!doc) return false;
      return doc.service !== "github" || openGitHubLinksInBuzz();
    },
    component: ({ target }) => {
      const doc = onlineDocument(target);
      return doc ? (
        <OnlineDocumentView
          key={target}
          doc={doc}
          shared={target}
          View={View}
          edited={edited}
          onEdit={markEdited}
        />
      ) : null;
    },
  });
};
