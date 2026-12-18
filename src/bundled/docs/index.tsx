import type { PluginModule } from "../../plugins/api";
import { createDocsWorkspace, type DocsWorkspace } from "./workspace";
import { docTools } from "./tools";
import { parseDocUrl } from "./model";
import type { RelaySession } from "../../features/relay/session";
import { WorkingDocPanel, WorkingDocsPage } from "./WorkingDocsPage";
import { DocsUiProvider } from "./ui";
import { workingRoute } from "./working-route";
import { DocLink } from "./DocLink";
import { DocsSettings } from "./DocsSettings";
import { createImagePreference } from "./image-preference";
import {
  docsViewState,
  setDocsView,
  subscribeDocsView,
} from "./view-preference";
import { NoteIcon } from "../../shared/design-system/icons";
import styles from "../../shared/InlineReference.module.css";

export const inject = [
  "pages",
  "relay",
  "navigation",
  "panels",
  "agents",
  "conversation",
  "settingsCards",
  "communityReader",
];
export const apply: PluginModule["apply"] = (ctx) => {
  const relay = ctx.relay;
  const imagePreference = createImagePreference();
  const lifetime = new AbortController();
  const settingsId = "settings";
  const ui = {
    conversation: ctx.conversation.ui,
    panels: ctx.panels,
    imagePreference,
    openImageSettings() {
      if (lifetime.signal.aborted) return;
      void ctx.navigation.open({
        version: 1,
        kind: "settings",
        section: `${ctx.pluginOwner?.id ?? "buzz.docs"}/${settingsId}`,
      });
    },
  };
  // Agents read and change the Docs view with the settings tools. Loading
  // external images stays out: it is a privacy choice for the person alone.
  ctx.inject(["deviceSettings"], (scope) => {
    const settings = scope.deviceSettings;
    if (typeof settings?.register !== "function") return;
    settings.register({
      id: "view",
      description:
        "Show the Docs page as a grid of cards or a list, on this device.",
      schema: { type: "string", enum: ["grid", "list"] },
      read: docsViewState,
      write: (value) => setDocsView(value === "list" ? "list" : "grid"),
      subscribe: subscribeDocsView,
    });
  });
  ctx.agents.addInstructions({
    id: "docs",
    text: "For document deliverables, prefer a live Doc to a .md attachment unless the person requests a file. Call doc_help for the create/verify/link/update workflow. Update the same Doc on follow-ups; never broaden sharing automatically. Docs, Canvas and published notes use separate tools.",
  });
  const workspaces = new Map<RelaySession, DocsWorkspace>();
  const getWorkspace = (session: RelaySession) => {
    session.lifetimeSignal.throwIfAborted();
    let workspace = workspaces.get(session);
    if (!workspace) {
      workspace = createDocsWorkspace(session);
      workspaces.set(session, workspace);
      const owned = workspace;
      session.lifetimeSignal.addEventListener(
        "abort",
        () => {
          owned.dispose();
          workspaces.delete(session);
        },
        { once: true, signal: lifetime.signal },
      );
    }
    return workspace;
  };
  ctx.effect(() => () => {
    lifetime.abort();
    imagePreference.dispose();
    for (const workspace of workspaces.values()) workspace.dispose();
    workspaces.clear();
  });
  ctx.settingsCards.register({
    id: settingsId,
    title: "Docs",
    group: "Plugins",
    icon: NoteIcon,
    component: ({ active }) => (
      <DocsSettings preference={imagePreference} active={active} />
    ),
  });
  for (const tool of docTools((client) => {
    const connection =
      ctx.agents.relay(client.key)?.snapshot() ?? relay.snapshot();
    return connection.status === "ready"
      ? getWorkspace(connection.session)
      : undefined;
  }))
    ctx.agents.addTool(tool);
  ctx.conversation.registerLink({
    id: "doc",
    title: "Doc links",
    matches: (url) => !!parseDocUrl(url),
    order: -10,
    className: styles.link,
    component: ({ url }) => <DocLink url={url} getWorkspace={getWorkspace} />,
  });
  ctx.panels.register({
    id: "doc",
    addressable: true,
    title: "Docs",
    keepOpen: true,
    channelPlacement: "tab",
    matches: (target) => !!parseDocUrl(target),
    component: (props) => (
      <DocsUiProvider value={ui}>
        <WorkingDocPanel
          key={props.target}
          {...props}
          relay={relay}
          getWorkspace={getWorkspace}
          navigator={ctx.navigation}
        />
      </DocsUiProvider>
    ),
  });
  ctx.pages.register({
    id: "docs",
    title: "Docs",
    layout: "workspace",
    primary: true,
    placement: "dock",
    route: {
      version: 1,
      validate: (params) => !!workingRoute(params),
    },
    component: (props) => (
      <DocsUiProvider value={ui}>
        <WorkingDocsPage
          {...props}
          communities={ctx.communityReader}
          relay={relay}
          getWorkspace={getWorkspace}
          navigator={ctx.navigation}
        />
      </DocsUiProvider>
    ),
  });
};
