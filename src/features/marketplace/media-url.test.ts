import { expect, it } from "vitest";
import { bundledMediaUrl, listingImageUrl } from "./media-url";

it.each([
  "http://example.com/logo",
  "https://user@example.com/logo",
  "buzz-media:abc",
  "https://127.0.0.1/image",
  "https://[::1]/image",
  "https://localhost/image",
  "https://0.0.0.0/image",
  "https://[::]/image",
  "https://[::ffff:127.0.0.1]/image",
  "https://[::ffff:7fff:1234]/image",
  "https://[::ffff:0.0.0.0]/image",
  "../demo.mp4",
  "/assets/../../private.webp",
  "/assets/./demo.mp4",
  "/assets//demo.mp4",
  "/api/image.webp",
  "javascript:void(0)",
  "//example.com/logo",
])("falls back for unsupported listing media %s", (url) => {
  expect(listingImageUrl(url)).toBeUndefined();
  expect(bundledMediaUrl(url)).toBeUndefined();
});

it("allows bundled previews and HTTPS images without preloading remote video", () => {
  expect(listingImageUrl("/src/bundled/screenshots/buzz.acp.webp")).toBe(
    "/src/bundled/screenshots/buzz.acp.webp",
  );
  expect(listingImageUrl("/assets/buzz.docs--02-abc123.webp")).toBe(
    "/assets/buzz.docs--02-abc123.webp",
  );
  expect(bundledMediaUrl("./assets/demo.mp4")).toBe("./assets/demo.mp4");
  expect(listingImageUrl("https://example.com/image")).toBe(
    "https://example.com/image",
  );
  expect(bundledMediaUrl("https://example.com/video")).toBeUndefined();
});
