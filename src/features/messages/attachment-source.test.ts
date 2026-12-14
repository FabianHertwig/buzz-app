import { expect, it } from "vitest";
import { isNativeMediaSource, isProxySource } from "./attachment-source";

const media = `https://relay.test/media/${"a".repeat(64)}.thumb.jpg`;
it.each(["buzz-media://localhost", "http://buzz-media.localhost"])(
  "recognizes exact %s media sources",
  (origin) => {
    expect(isNativeMediaSource(`${origin}/${encodeURIComponent(media)}`)).toBe(
      true,
    );
    expect(
      isNativeMediaSource(`${origin}/${encodeURIComponent(media)}?channel=c`),
    ).toBe(true);
    expect(
      isNativeMediaSource(
        `${origin}/${encodeURIComponent(media)}?cache=no-store`,
      ),
    ).toBe(true);
  },
);
it.each([
  `buzz-media://evil.test/${encodeURIComponent(media)}`,
  `https://buzz-media.localhost/${encodeURIComponent(media)}`,
  `http://buzz-media.localhost.evil.test/${encodeURIComponent(media)}`,
  `buzz-media://localhost:123/${encodeURIComponent(media)}`,
  `buzz-media://localhost/${encodeURIComponent(media)}?url=evil`,
  `buzz-media://localhost/${encodeURIComponent(media)}?channel=c&url=evil`,
  `buzz-media://localhost/${encodeURIComponent(media)}?cache=reload`,
  `buzz-media://localhost/${encodeURIComponent(media)}#fragment`,
  `buzz-media://localhost/${encodeURIComponent("https://relay.test/other")}`,
  `buzz-media://localhost/${encodeURIComponent("https://evil.test/media/../../../secret")}`,
  `buzz-media://localhost/${encodeURIComponent(`http://relay.test/media/${"a".repeat(64)}`)}`,
  `buzz-media://localhost/${encodeURIComponent(`https://user:pass@relay.test/media/${"a".repeat(64)}`)}`,
  "buzz-media://localhost/%invalid",
  "javascript:alert(1)",
])("rejects untrusted native lookalike %s", (source) => {
  expect(isNativeMediaSource(source)).toBe(false);
});

it("accepts only same-origin relay proxy media paths", () => {
  expect(isProxySource("/api/relay/media?url=https%3A%2F%2Frelay.test")).toBe(
    true,
  );
  expect(isProxySource("/api/relay/primary/media")).toBe(true);
  expect(isProxySource("//other.example/api/relay/x/media")).toBe(false);
  expect(isProxySource("/\\other.example/api/relay/x/media")).toBe(false);
  expect(isProxySource("https://other.example/api/relay/x/media")).toBe(false);
});
