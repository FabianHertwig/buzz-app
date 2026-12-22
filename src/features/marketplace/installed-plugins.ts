// External plugins are managed in Installed. The default catalog only lists bundled plugins.
export const installedPluginsTarget = {
  version: 1,
  kind: "settings",
  section: "plugins",
  route: { version: 1, params: { pluginTab: "installed" } },
} as const;
