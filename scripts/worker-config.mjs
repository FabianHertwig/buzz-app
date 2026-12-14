import { createRequire } from "node:module";

const fromRoot = createRequire(new URL("../package.json", import.meta.url));
const fromMarkdown = createRequire(
  fromRoot.resolve("mdast-util-from-markdown"),
);
const decodeNamedCharacterReferenceWorker = fromMarkdown.resolve(
  "decode-named-character-reference",
);

/** `decode-named-character-reference` maps `browser` to a DOM entrypoint that
 * calls `document.createElement` at module load, crashing Web Workers. Aliasing
 * it to its pure-JS worker entrypoint keeps dev/fixture workers DOM-free
 * without applying the `worker` condition to client-only packages. */
export const devWorkerAliases = [
  {
    find: /^decode-named-character-reference$/,
    replacement: decodeNamedCharacterReferenceWorker,
  },
];

/** Vite worker bundles default to the `browser` export condition. Resolving
 * `decode-named-character-reference` to its pure-JS worker entrypoint inside
 * worker builds keeps Web Worker chunks DOM-free without changing the
 * main-thread bundle. */
export const workerConfig = {
  format: "es",
  plugins: () => [
    {
      name: "buzz-worker-decode-named-character-reference",
      enforce: "pre",
      resolveId(source) {
        if (source === "decode-named-character-reference")
          return decodeNamedCharacterReferenceWorker;
        return null;
      },
    },
  ],
};
