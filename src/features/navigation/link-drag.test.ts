import { expect, it } from "vitest";
import { canonicalDroppedLink } from "./link-drag";

it("keeps credential-free web references and rejects unsafe drops", () => {
  expect(canonicalDroppedLink("https://example.org/reference")).toBe(
    "https://example.org/reference",
  );
  for (const link of [
    "https://user:pass@example.org/",
    "javascript:alert(1)",
    "https://example.org/\u202e",
    "https://example.org/\nsecond",
  ]) {
    expect(canonicalDroppedLink(link)).toBeUndefined();
  }
  expect(canonicalDroppedLink("buzz://channel/general?ignore")).toBe(
    "buzz://channel/general",
  );
});
