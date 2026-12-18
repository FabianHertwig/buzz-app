import { invoke } from "@tauri-apps/api/core";
import { expect, it, vi } from "vitest";
import { loadPublisherCatalog } from "./publisher-catalog";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  isTauri: () => false,
}));

it("filters local publisher images before previews and details consume them", async () => {
  const preview = "https://plugins.example/preview.png";
  const screenshot = "https://plugins.example/screenshot.png";
  vi.mocked(invoke).mockResolvedValueOnce(
    JSON.stringify({
      schemaVersion: 1,
      plugins: [
        {
          id: "example.notes",
          slug: "notes",
          name: "Notes",
          artifact: {
            url: "https://plugins.example/notes.json",
            sha256: "a".repeat(64),
          },
          logo: { url: "https://localhost/logo.png" },
          demo: {
            poster: { url: "https://127.0.0.1/poster.png" },
            preview: { url: preview },
            screenshots: [
              { url: "https://[::1]/local.png" },
              { url: screenshot, caption: "Notes" },
            ],
          },
        },
      ],
    }),
  );
  const [listing] = await loadPublisherCatalog();
  expect(listing).toMatchObject({
    logo: undefined,
    artwork: preview,
    screenshots: [{ url: screenshot, caption: "Notes" }],
  });
});

it("leaves legacy links with their plugin in browsers even with a configured catalog", async () => {
  vi.stubEnv("VITE_BUZZ_PLUGIN_CATALOG_ENABLED", "1");
  vi.stubEnv(
    "VITE_BUZZ_PLUGIN_CATALOG_LEGACY_ID",
    "example.legacy-marketplace",
  );
  vi.resetModules();
  try {
    const catalog = await import("./publisher-catalog");
    expect(
      catalog.legacyPublisherMarketplaceTarget({
        version: 1,
        kind: "plugin",
        pluginId: "example.legacy-marketplace",
        pageId: "marketplace",
      }),
    ).toBeUndefined();
    expect(catalog.publisherCatalogEnabled).toBe(false);
  } finally {
    vi.unstubAllEnvs();
    vi.resetModules();
  }
});
