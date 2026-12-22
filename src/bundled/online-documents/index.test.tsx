// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { Context } from "@deepseek-ai/cordis";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, expect, it } from "vitest";
import type { BrowserViewProps } from "../../features/browser/api";
import {
  openLinksInBrowser,
  setOpenLinksInBrowser,
} from "../../features/browser/link-preference";
import { PanelsService } from "../../features/panels/service";
import { flush } from "../../features/relay/testing";
import { createPluginManager } from "../../plugins/manager";
import { bundledPlugins } from "..";
import { parseCodeLink } from "../github/code";
import {
  openGitHubLinksInBuzz,
  setOpenGitHubLinksInBuzz,
} from "../github/link-preference";
import * as onlineDocuments from "./index";
import manifest from "./manifest.json";

const disposals: (() => Promise<void>)[] = [];

afterEach(async () => {
  cleanup();
  for (const dispose of disposals.splice(0)) await dispose();
  setOpenLinksInBrowser(false);
  setOpenGitHubLinksInBuzz(true);
  localStorage.clear();
});

async function mountPlugin(
  available: boolean,
  extra: Parameters<typeof createPluginManager>[1]["bundled"] = [],
) {
  const ctx = new Context();
  const plugins = createPluginManager(ctx, {
    bundled: [
      {
        manifest: { ...manifest, apiVersion: 1 },
        module: onlineDocuments,
        enabledByDefault: false,
      },
      ...extra,
    ],
  });
  disposals.push(async () => {
    await plugins.dispose();
    await ctx.fiber.dispose();
  });
  const panels = new PanelsService(ctx);
  const views: BrowserViewProps[] = [];
  let mounts = 0;
  function BrowserView(props: BrowserViewProps) {
    views.push(props);
    useEffect(() => {
      mounts += 1;
    }, []);
    return <div data-testid="browser-view">{props.url}</div>;
  }
  ctx.provide("browser", { available, View: BrowserView });
  await plugins.change("enable", manifest.id);
  await flush();
  return { ctx, plugins, panels, views, getMounts: () => mounts };
}

function resolvePanel(panels: PanelsService, target: string) {
  const panel = panels.resolve(target);
  if (!panel) throw new Error(`Expected panel for ${target}`);
  return panel.component;
}

it("ships off by default and registers no panel when the host browser view is unavailable", async () => {
  expect(
    bundledPlugins.find((plugin) => plugin.manifest.id === manifest.id)
      ?.enabledByDefault,
  ).toBe(false);
  const { panels } = await mountPlugin(false);
  expect(panels.snapshot()).toEqual([]);
});

it("claims matched links at order 50 as a non-inline tab, yields to dedicated plugins, beats catch-alls, and unregisters on disable", async () => {
  const docUrl = "https://docs.google.com/document/d/abc/edit";
  const { plugins, panels } = await mountPlugin(true, [
    {
      manifest: { id: "example.catch-all", name: "Catch all", apiVersion: 1 },
      enabledByDefault: true,
      module: {
        inject: ["panels"],
        apply: (ctx) => {
          ctx.panels.register({
            id: "catch-all",
            title: "Catch all",
            order: 100,
            matches: () => true,
            component: () => null,
          });
        },
      },
    },
    {
      manifest: { id: "example.dedicated", name: "Dedicated", apiVersion: 1 },
      enabledByDefault: false,
      module: {
        inject: ["panels"],
        apply: (ctx) => {
          ctx.panels.register({
            id: "dedicated-docs",
            title: "Dedicated",
            matches: (url) => url.startsWith("https://docs.google.com/"),
            component: () => null,
          });
        },
      },
    },
  ]);

  const resolved = panels.resolve(docUrl);
  expect(resolved?.id).toBe("online-document");
  expect(resolved?.inline).toBe(false);
  expect(panels.resolve("https://example.org/page")?.id).toBe("catch-all");

  await plugins.change("enable", "example.dedicated");
  await flush();
  expect(panels.resolve(docUrl)?.id).toBe("dedicated-docs");

  await plugins.change("disable", manifest.id);
  await flush();
  expect(
    panels.snapshot().some((panel) => panel.pluginId === manifest.id),
  ).toBe(false);
});

it("claims all GitHub Markdown forms ahead of GitHub's file panel, leaves other files to it, and honors Open GitHub links in Buzz", async () => {
  const readmeBlob =
    "https://github.com/example-org/example-repo/blob/main/README.md";
  const markdownLinks = [
    readmeBlob,
    "https://github.com/example-org/example-repo/blob/main/README.md#install",
    "https://github.com/example-org/example-repo/blob/main/README.md#L1-L5",
    "https://github.com/example-org/example-repo/raw/main/README.md",
    "https://raw.githubusercontent.com/example-org/example-repo/main/README.md",
  ];
  const codeLink =
    "https://github.com/example-org/example-repo/blob/main/src/index.ts";
  const docUrl = "https://docs.google.com/document/d/abc/edit";
  const sharePointUrl = "https://example.sharepoint.com/:w:/s/team/ID";
  const { plugins, panels } = await mountPlugin(true, [
    {
      manifest: { id: "example.github-code", name: "GitHub", apiVersion: 1 },
      enabledByDefault: true,
      module: {
        inject: ["panels"],
        apply: (ctx) => {
          ctx.panels.register({
            id: "code",
            title: "File",
            matches: (target) =>
              !openLinksInBrowser() &&
              openGitHubLinksInBuzz() &&
              !!parseCodeLink(target),
            component: () => null,
          });
        },
      },
    },
    {
      manifest: {
        id: "example.specialized-markdown",
        name: "Markdown",
        apiVersion: 1,
      },
      enabledByDefault: false,
      module: {
        inject: ["panels"],
        apply: (ctx) => {
          ctx.panels.register({
            id: "specialized-markdown",
            title: "Markdown",
            order: -10,
            matches: (target) => target.endsWith(".md"),
            component: () => null,
          });
        },
      },
    },
  ]);

  for (const link of markdownLinks) {
    expect(panels.resolve(link)?.id).toBe("online-document");
  }
  expect(panels.resolve(codeLink)?.id).toBe("code");

  setOpenGitHubLinksInBuzz(false);
  for (const link of markdownLinks) {
    expect(panels.resolve(link)).toBeUndefined();
  }
  expect(panels.resolve(docUrl)?.id).toBe("online-document");
  expect(panels.resolve(sharePointUrl)?.id).toBe("online-document");

  setOpenGitHubLinksInBuzz(true);
  for (const link of markdownLinks) {
    expect(panels.resolve(link)?.id).toBe("online-document");
  }

  await plugins.change("enable", "example.specialized-markdown");
  await flush();
  expect(panels.resolve(readmeBlob)?.id).toBe("specialized-markdown");
});

it("leaves matched links to the browser while Open links in your browser is on", async () => {
  const { panels } = await mountPlugin(true);
  const docUrl = "https://docs.google.com/document/d/abc/edit";
  const markdownUrl =
    "https://github.com/example-org/example-repo/blob/main/README.md";
  expect(panels.resolve(docUrl)?.id).toBe("online-document");
  expect(panels.resolve(markdownUrl)?.id).toBe("online-document");
  setOpenLinksInBrowser(true);
  expect(panels.resolve(docUrl)).toBeUndefined();
  expect(panels.resolve(markdownUrl)).toBeUndefined();
  setOpenLinksInBrowser(false);
  expect(panels.resolve(docUrl)?.id).toBe("online-document");
  expect(panels.resolve(markdownUrl)?.id).toBe("online-document");
});

const close = () => {};

it("opens Google, Microsoft, and GitHub Markdown links with per-service storage, tab labels, and original Open in browser URLs", async () => {
  const { panels, views } = await mountPlugin(true);
  const file = "https://drive.google.com/file/d/abc/view";
  const deck = "https://example.sharepoint.com/:p:/s/team/ID";
  const raw =
    "https://raw.githubusercontent.com/example-org/example-repo/main/README.md?token=SECRET";
  const blob =
    "https://github.com/example-org/example-repo/blob/main/README.md";

  const Panel = resolvePanel(panels, file);
  const { rerender } = render(<Panel target={file} close={close} />);
  expect(views.at(-1)).toEqual({
    url: file,
    storage: "buzz.online-documents.google",
    label: "Google Drive",
    park: true,
  });
  expect(screen.queryByRole("group", { name: "Page mode" })).toBeNull();
  const open = screen.getByRole("link", { name: /Open in browser/ });
  expect(open).toHaveAttribute("href", file);
  expect(open).toHaveAttribute("target", "_blank");

  rerender(<Panel target={deck} close={close} />);
  expect(views.at(-1)).toEqual({
    url: deck,
    storage: "buzz.online-documents.microsoft",
    label: "PowerPoint",
    park: true,
  });

  rerender(<Panel target={raw} close={close} />);
  expect(views.at(-1)).toEqual({
    url: blob,
    storage: "buzz.online-documents.github",
    label: "GitHub",
    park: true,
  });
  expect(screen.queryByRole("group", { name: "Page mode" })).toBeNull();
  expect(screen.getByRole("link", { name: /Open in browser/ })).toHaveAttribute(
    "href",
    raw,
  );
});

it("opens editable links read-only first, parks View until Edit is clicked, and reloads View fresh afterward including after reopen", async () => {
  const { panels, views, getMounts } = await mountPlugin(true);
  const url = (id: string, page: string) =>
    `https://docs.google.com/document/d/${id}/${page}`;
  const Panel = resolvePanel(panels, url("a", "edit"));
  const shown = () => screen.getByTestId("browser-view").textContent;
  const pressed = () =>
    screen
      .getAllByRole("button")
      .filter((button) => button.getAttribute("aria-pressed") === "true")
      .map((button) => button.textContent);

  const { rerender, unmount } = render(
    <Panel target={url("a", "edit")} close={close} />,
  );
  expect([shown(), pressed(), views.at(-1)?.park]).toEqual([
    url("a", "preview"),
    ["View"],
    true,
  ]);

  rerender(<Panel target={url("a", "edit")} close={close} />);
  expect(getMounts()).toBe(1);

  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  expect([shown(), pressed(), views.at(-1)?.park]).toEqual([
    url("a", "edit"),
    ["Edit"],
    true,
  ]);
  expect(screen.getByRole("link", { name: /Open in browser/ })).toHaveAttribute(
    "href",
    url("a", "edit"),
  );

  fireEvent.click(screen.getByRole("button", { name: "View" }));
  expect([shown(), pressed(), views.at(-1)?.park]).toEqual([
    url("a", "preview"),
    ["View"],
    false,
  ]);
  expect(getMounts()).toBe(3);

  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  rerender(<Panel target={url("b", "edit")} close={close} />);
  expect([shown(), pressed(), views.at(-1)?.park]).toEqual([
    url("b", "preview"),
    ["View"],
    true,
  ]);

  rerender(<Panel target={url("a", "edit")} close={close} />);
  expect([shown(), pressed(), views.at(-1)?.park]).toEqual([
    url("a", "preview"),
    ["View"],
    false,
  ]);

  unmount();
  const reopened = render(<Panel target={url("a", "edit")} close={close} />);
  expect([shown(), pressed(), views.at(-1)?.park]).toEqual([
    url("a", "preview"),
    ["View"],
    false,
  ]);

  reopened.rerender(
    <Panel target="https://example.org/unmatched" close={close} />,
  );
  expect(screen.queryByTestId("browser-view")).toBeNull();
});
