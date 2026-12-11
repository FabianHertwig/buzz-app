import { defineConfig } from "vite";

// Builds the standalone headless agent host (buzz-agent-host): one Node script with its dependencies
// bundled, run as `node dist-headless/buzz-agent-host.mjs`.
export default defineConfig({
  publicDir: false,
  ssr: { noExternal: true, target: "node" },
  build: {
    outDir: "dist-headless",
    emptyOutDir: true,
    ssr: "src/headless/main.ts",
    rolldownOptions: {
      output: { entryFileNames: "buzz-agent-host.mjs", codeSplitting: false },
    },
  },
});
