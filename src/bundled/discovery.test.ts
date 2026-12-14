import { expect, it } from "vitest";
import { bundledPlugins } from ".";

it("keeps built-in conversation features out of the optional catalog", () => {
  const ids = bundledPlugins.map(({ manifest }) => manifest.id);
  expect(ids).not.toContain("buzz.emoji");
  expect(ids).not.toContain("buzz.mentions");
});

it("lists Codex before Claude, so new agents default to the harness without a key step", () => {
  const ids = bundledPlugins.map(({ manifest }) => manifest.id);
  expect(ids.indexOf("buzz.codex")).toBeGreaterThanOrEqual(0);
  expect(ids.indexOf("buzz.codex")).toBeLessThan(
    ids.indexOf("buzz.claude-code"),
  );
});
