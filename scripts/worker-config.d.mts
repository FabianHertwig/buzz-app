import type { Alias, PluginOption } from "vite";

export const workerConfig: {
  format: "es";
  plugins: () => PluginOption[];
};

export const devWorkerAliases: Alias[];
