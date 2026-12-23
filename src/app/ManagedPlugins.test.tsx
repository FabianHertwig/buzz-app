// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { StrictMode } from "react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import type { PluginManager } from "../plugins/manager";
import type {
  Catalog,
  ImportPreview,
  ManagedEntry,
  ManagedPlugins as Policy,
} from "../plugins/types";
import { createPluginInstallRequests } from "../plugins/installer";
import { installedPackages } from "../plugins/installed-packages";
import {
  managedPluginListing,
  ManagedPlugins,
  UrlPluginInstallReview,
} from "./ManagedPlugins";

const { bootstrapSource } = vi.hoisted(() => {
  const bootstrapSource = "Bootstrap example";
  vi.stubEnv(
    "VITE_BUZZ_INSTALL_ONLY_RECOMMENDATIONS",
    JSON.stringify([{ source: bootstrapSource, id: "example.managed" }]),
  );
  return { bootstrapSource };
});

afterEach(cleanup);
afterAll(() => vi.unstubAllEnvs());

const commit = "0123456789abcdef0123456789abcdef01234567";
const entry = (
  state: ManagedEntry["state"],
  overrides: Partial<ManagedEntry> = {},
): ManagedEntry => ({
  id: "example.managed",
  repository: "https://example.com/plugins",
  reference: "v1",
  commit,
  path: "dist",
  state,
  ...overrides,
});
const ready = (
  plugins: ManagedEntry[],
  problems: string[] = [],
): Extract<Policy, { status: "ready" }> => ({
  status: "ready",
  path: "/data/managed-plugins.json",
  source: "Example Org",
  plugins,
  problems,
});
const manifest = {
  id: "example.managed",
  name: "Managed example",
  apiVersion: 1 as const,
};
const preview = (overrides: Partial<ImportPreview> = {}): ImportPreview => ({
  token: "preview",
  source: "https://example.com/plugins",
  commit,
  warnings: [],
  candidates: [{ path: "dist", revision: "new", manifest }],
  ...overrides,
});
const installed = {
  manifest: { ...manifest, name: "Installed example" },
  source: "external" as const,
  enabled: true,
  revision: "old",
  previous: null,
  reloadable: false,
  error: null,
};
const catalog = (plugins: Catalog["plugins"] = []): Catalog => ({
  profile: "test",
  location: "test",
  plugins,
});

function harness(options: { git?: ReturnType<typeof vi.fn> } = {}) {
  const git = options.git ?? vi.fn(async () => preview());
  const imports = { git, discard: vi.fn(async () => {}) };
  const manager = {
    imports,
    installImport: vi.fn(async () => true),
    change: vi.fn(async () => true),
    refreshManaged: vi.fn(async () => true),
    snapshot: vi.fn(() => ({
      error: null as string | null,
      configuration: {
        status: "ready" as const,
        catalog: catalog(),
        externalPluginsPaused: false,
      },
    })),
  };
  return { manager, imports, git };
}
function show(
  manager: unknown,
  managed: Policy | undefined,
  plugins: Catalog["plugins"] = [],
  extra: {
    busy?: boolean;
    strict?: boolean;
    holdReview?: () => () => void;
    listings?: Parameters<typeof ManagedPlugins>[0]["listings"];
  } = {},
) {
  const ui = (
    <ManagedPlugins
      plugins={manager as PluginManager}
      managed={managed}
      catalog={catalog(plugins)}
      busy={extra.busy ?? false}
      holdReview={extra.holdReview}
      listings={extra.listings}
    />
  );
  return render(extra.strict ? <StrictMode>{ui}</StrictMode> : ui);
}

it("renders nothing without a policy, in the browser, or when everything is current", () => {
  const { manager } = harness();
  const none = show(manager, undefined);
  expect(none.container).toBeEmptyDOMElement();
  none.unmount();
  const current = show(manager, ready([entry("current")]), [installed]);
  expect(current.container).toBeEmptyDOMElement();
  current.unmount();
  const web = show({ imports: undefined }, ready([entry("missing")]));
  expect(web.container).toBeEmptyDOMElement();
});

it("lists pending recommendations under their source without installing anything", () => {
  const { manager, git } = harness();
  show(
    manager,
    ready([
      entry("missing"),
      entry("outdated", { id: "example.moved" }),
      entry("other", { id: "example.other" }),
    ]),
  );
  const group = screen.getByRole("region", {
    name: "Recommended by Example Org",
  });
  expect(
    within(group).getByRole("button", {
      name: "Install example.managed",
    }),
  ).toBeEnabled();
  expect(
    within(group).getByRole("button", { name: "Review update example.moved" }),
  ).toBeVisible();
  expect(within(group).getByText(/Update recommended/)).toBeVisible();
  expect(
    within(group).getByText(/Installed from a different source/),
  ).toBeVisible();
  expect(within(group).getAllByRole("button")).toHaveLength(2);
  expect(git).not.toHaveBeenCalled();
});

it("doesn't recommend a manual entry until an installed copy is outdated", () => {
  const { manager } = harness();
  const missing = show(
    manager,
    ready([entry("missing", { install: "manual" })]),
  );
  expect(missing.container).toBeEmptyDOMElement();
  missing.unmount();
  show(manager, ready([entry("outdated", { install: "manual" })]), [installed]);
  expect(
    screen.getByRole("button", { name: "Review update example.managed" }),
  ).toBeVisible();
});

it("reviews at the pinned commit, then installs and enables only after confirmation", async () => {
  const { manager, git, imports } = harness();
  show(manager, ready([entry("missing")]), [], { strict: true });
  fireEvent.click(
    screen.getByRole("button", { name: "Install example.managed" }),
  );
  const dialog = await screen.findByRole("dialog", {
    name: "Review Managed example Plugin access",
  });
  await within(dialog).findByText(`Commit: ${commit}`);
  expect(git).toHaveBeenCalledExactlyOnceWith(
    "https://example.com/plugins",
    "v1",
    undefined,
    { commit, path: "dist" },
  );
  expect(within(dialog).getByText(/Recommended by Example Org/)).toBeVisible();
  expect(manager.installImport).not.toHaveBeenCalled();
  fireEvent.click(
    within(dialog).getByRole("button", { name: "Install plugin" }),
  );
  await waitFor(() =>
    expect(manager.installImport).toHaveBeenCalledExactlyOnceWith(
      "preview",
      "dist",
    ),
  );
  await waitFor(() =>
    expect(manager.change).toHaveBeenCalledExactlyOnceWith(
      "enable",
      "example.managed",
    ),
  );
  expect(imports.discard).toHaveBeenCalledWith("preview");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("reviews a URL recommendation from its pinned artifact without Git", async () => {
  const { manager, git } = harness();
  const sha256 = "a".repeat(64);
  const url = vi.fn(async () =>
    preview({
      source: "https://cdn.example.com/example.managed.json",
      commit: null,
      candidates: [{ path: ".", revision: sha256, manifest }],
    }),
  );
  Object.assign(manager.imports, { url });
  show(
    manager,
    ready([
      {
        id: "example.managed",
        url: "https://cdn.example.com/example.managed.json",
        sha256,
        state: "missing",
      },
    ]),
    [],
    {
      strict: true,
      listings: [
        {
          slug: "managed-example",
          name: "Managed example",
          tagline: "An example from the catalog.",
          description: "",
          category: "",
          owner: "",
          demo: undefined,
          artwork: undefined,
          artifact: {
            id: "example.managed",
            url: "https://catalog.example.com/example.managed.json",
            sha256,
          },
        },
      ],
    },
  );
  expect(screen.getByText("An example from the catalog.")).toBeVisible();
  fireEvent.click(
    screen.getByRole("button", { name: "Install Managed example" }),
  );
  const dialog = await screen.findByRole("dialog", {
    name: "Review Managed example Plugin access",
  });
  expect(url).toHaveBeenCalledExactlyOnceWith(
    "https://cdn.example.com/example.managed.json",
    sha256,
  );
  expect(git).not.toHaveBeenCalled();
  fireEvent.click(
    within(dialog).getByRole("button", { name: "Install plugin" }),
  );
  await waitFor(() =>
    expect(manager.installImport).toHaveBeenCalledExactlyOnceWith(
      "preview",
      ".",
    ),
  );
});

it("uses the pinned recommendation's setup at checkout and when reopened", () => {
  const sha256 = "a".repeat(64);
  const listing = (name: string) => ({
    slug: name,
    name,
    tagline: "",
    description: "",
    category: "",
    owner: "",
    demo: undefined,
    artwork: undefined,
    artifact: {
      id: manifest.id,
      url: `https://example.org/${name}.json`,
      sha256,
    },
    setup: [{ title: "Connect", detail: "", command: `${name} connect` }],
  });
  const alpha = listing("alpha");
  const beta = listing("beta");
  const policy = { ...beta.artifact, state: "missing" as const };
  const plugin = {
    ...installed,
    revision: sha256,
    updateSource: beta.artifact,
  };
  for (const feed of [
    [alpha, beta],
    [beta, alpha],
  ]) {
    const checkout = managedPluginListing(policy, feed);
    const reopened = installedPackages(
      [plugin],
      ready([policy]),
      feed,
    ).matched.get(policy.id);
    expect(checkout).toEqual(beta);
    expect(reopened).toEqual(checkout);
  }
  expect(managedPluginListing(policy, [alpha])).not.toHaveProperty("setup");
  expect(
    managedPluginListing(policy, [alpha, listing("gamma")]),
  ).toBeUndefined();
  expect(
    managedPluginListing(policy, [beta, { ...alpha, artifact: beta.artifact }]),
  ).toBeUndefined();
});

it("refuses a URL artifact that is a different plugin", async () => {
  const { manager, imports } = harness();
  const url = vi.fn(async () =>
    preview({
      commit: null,
      candidates: [
        {
          path: ".",
          revision: "b".repeat(64),
          manifest: { ...manifest, id: "example.other" },
        },
      ],
    }),
  );
  Object.assign(manager.imports, { url });
  show(
    manager,
    ready([
      {
        id: "example.managed",
        url: "https://cdn.example.com/example.managed.json",
        sha256: "b".repeat(64),
        state: "missing",
      },
    ]),
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Install example.managed" }),
  );
  const dialog = await screen.findByRole("dialog");
  expect(
    await within(dialog).findByText(
      "The plugin at this URL is example.other, not example.managed.",
    ),
  ).toBeVisible();
  expect(imports.discard).toHaveBeenCalledWith("preview");
  expect(manager.installImport).not.toHaveBeenCalled();
});

const market = { id: "example.market", name: "Market" };

it("holds install requests off while a managed review is open, including one already admitted", async () => {
  const { manager } = harness();
  const requests = createPluginInstallRequests();
  const source = {
    repository: "https://example.com/other.git",
    reference: "main",
  };
  show(manager, ready([entry("missing")]), [], {
    strict: true,
    holdReview: requests.holdReview,
  });
  const admitted = requests.request(source, market);
  const id = requests.snapshot()?.id ?? 0;
  fireEvent.click(
    screen.getByRole("button", { name: "Install example.managed" }),
  );
  const dialog = await screen.findByRole("dialog");
  expect(requests.claim(id)).toBe(false);
  await expect(admitted).resolves.toBe("unavailable");
  await expect(requests.request(source, market)).resolves.toBe("unavailable");
  fireEvent.keyDown(dialog, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  const later = requests.request(source, market);
  expect(requests.snapshot()).toBeDefined();
  requests.settle(requests.snapshot()?.id ?? 0, "cancelled");
  await later;
});

it("keeps a new plugin disabled when the user opts out", async () => {
  const { manager } = harness();
  show(manager, ready([entry("missing")]));
  fireEvent.click(
    screen.getByRole("button", { name: "Install example.managed" }),
  );
  const dialog = await screen.findByRole("dialog");
  fireEvent.click(
    await within(dialog).findByRole("switch", { name: "Enable plugin" }),
  );
  fireEvent.click(
    within(dialog).getByRole("button", { name: "Install plugin" }),
  );
  await waitFor(() => expect(manager.installImport).toHaveBeenCalled());
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(manager.change).not.toHaveBeenCalled();
});

it("discards the preview when the review is cancelled", async () => {
  const { manager, imports } = harness();
  show(manager, ready([entry("missing")]));
  fireEvent.click(
    screen.getByRole("button", { name: "Install example.managed" }),
  );
  const dialog = await screen.findByRole("dialog");
  const cancel = await within(dialog).findByRole("button", { name: "Cancel" });
  await waitFor(() => expect(cancel).toHaveFocus());
  fireEvent.click(cancel);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(imports.discard).toHaveBeenCalledWith("preview");
  expect(manager.installImport).not.toHaveBeenCalled();
});

it("offers an update for the installed plugin and preserves its enabled state", async () => {
  const { manager } = harness();
  show(manager, ready([entry("outdated")]), [{ ...installed, enabled: false }]);
  fireEvent.click(
    screen.getByRole("button", { name: "Review update example.managed" }),
  );
  const dialog = await screen.findByRole("dialog", {
    name: "Update Managed example",
  });
  expect(
    await within(dialog).findByText("This plugin will stay disabled."),
  ).toBeVisible();
  expect(
    within(dialog).queryByRole("switch", { name: "Enable plugin" }),
  ).toBeNull();
  fireEvent.click(within(dialog).getByRole("button", { name: "Update" }));
  await waitFor(() =>
    expect(manager.installImport).toHaveBeenCalledExactlyOnceWith(
      "preview",
      "dist",
    ),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(manager.change).not.toHaveBeenCalled();
});

it("refuses a moved reference and lets the user try again", async () => {
  const git = vi
    .fn()
    .mockRejectedValueOnce(
      "The repository reference is at commit abc, not the required commit def.",
    )
    .mockResolvedValue(preview());
  const { manager } = harness({ git });
  show(manager, ready([entry("missing")]));
  fireEvent.click(
    screen.getByRole("button", { name: "Install example.managed" }),
  );
  const dialog = await screen.findByRole("dialog");
  expect(await within(dialog).findByRole("alert")).toHaveTextContent(
    "not the required commit def",
  );
  expect(
    within(dialog).queryByRole("button", { name: "Install plugin" }),
  ).toBeNull();
  fireEvent.click(within(dialog).getByRole("button", { name: "Try again" }));
  expect(
    await within(dialog).findByRole("button", { name: "Install plugin" }),
  ).toBeEnabled();
  expect(git).toHaveBeenCalledTimes(2);
});

it("rejects a commit without the recommended plugin at the recommended path", async () => {
  const { manager, imports } = harness({
    git: vi.fn(async () =>
      preview({
        warnings: ["dist: No built plugin.js beside manifest.json"],
        candidates: [],
      }),
    ),
  });
  show(manager, ready([entry("missing")]));
  fireEvent.click(
    screen.getByRole("button", { name: "Install example.managed" }),
  );
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "dist: No built plugin.js beside manifest.json",
  );
  expect(imports.discard).toHaveBeenCalledWith("preview");
});

it("rejects a different plugin ID at the recommended path", async () => {
  const { manager } = harness({
    git: vi.fn(async () =>
      preview({
        candidates: [
          {
            path: "dist",
            revision: "new",
            manifest: { ...manifest, id: "example.other" },
          },
        ],
      }),
    ),
  });
  show(manager, ready([entry("missing")]));
  fireEvent.click(
    screen.getByRole("button", { name: "Install example.managed" }),
  );
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "example.other, not example.managed",
  );
});

it("keeps a failed installation open with its reason", async () => {
  const { manager } = harness();
  manager.installImport.mockResolvedValue(false);
  manager.snapshot.mockReturnValue({
    ...manager.snapshot(),
    error: "Registry is locked",
  });
  show(manager, ready([entry("missing")]));
  fireEvent.click(
    screen.getByRole("button", { name: "Install example.managed" }),
  );
  const dialog = await screen.findByRole("dialog");
  fireEvent.click(
    await within(dialog).findByRole("button", { name: "Install plugin" }),
  );
  expect(await within(dialog).findByRole("alert")).toHaveTextContent(
    "Registry is locked",
  );
  expect(manager.change).not.toHaveBeenCalled();
});

it("disables reviews while plugin management is busy", () => {
  const { manager } = harness();
  show(manager, ready([entry("missing")]), [], { busy: true });
  expect(
    screen.getByRole("button", { name: "Install example.managed" }),
  ).toBeDisabled();
});

it("reports an unusable file and ignored entries without recommending anything", () => {
  const { manager } = harness();
  const invalid = show(manager, {
    status: "invalid",
    path: "/data/managed-plugins.json",
    reason: "Invalid JSON: EOF while parsing",
  });
  expect(screen.getByRole("status")).toHaveTextContent(
    "/data/managed-plugins.json. Invalid JSON: EOF while parsing",
  );
  expect(screen.queryByRole("button")).toBeNull();
  invalid.unmount();
  show(
    manager,
    ready(
      [],
      ["Plugin 2: commit must be a full 40 or 64 digit hexadecimal object ID"],
    ),
  );
  expect(
    screen.getByRole("heading", { name: "Recommended plugins" }),
  ).toBeVisible();
  expect(screen.getByRole("status")).toHaveTextContent(
    "Plugin 2: commit must be",
  );
  expect(screen.queryByRole("button")).toBeNull();
});

const other = "fedcba9876543210fedcba9876543210fedcba98";

it("refuses a preview whose commit is not the pinned one, even when the host ignored the pin", async () => {
  const { manager, imports } = harness({
    git: vi.fn(async () => preview({ commit: other })),
  });
  show(manager, ready([entry("missing")]));
  fireEvent.click(
    screen.getByRole("button", { name: "Install example.managed" }),
  );
  const dialog = await screen.findByRole("dialog");
  expect(await within(dialog).findByRole("alert")).toHaveTextContent(
    `returned commit ${other}, not the recommended commit ${commit}`,
  );
  expect(imports.discard).toHaveBeenCalledWith("preview");
  expect(
    within(dialog).queryByRole("button", { name: "Install plugin" }),
  ).toBeNull();
  expect(manager.installImport).not.toHaveBeenCalled();
});

it("refuses a preview without a commit and accepts the pin in any letter case", async () => {
  const missing = harness({
    git: vi.fn(async () => preview({ commit: null })),
  });
  const first = show(missing.manager, ready([entry("missing")]));
  fireEvent.click(
    screen.getByRole("button", { name: "Install example.managed" }),
  );
  expect(await screen.findByRole("alert")).toHaveTextContent("unknown");
  first.unmount();
  cleanup();
  const upper = harness({
    git: vi.fn(async () => preview({ commit: commit.toUpperCase() })),
  });
  show(upper.manager, ready([entry("missing")]));
  fireEvent.click(
    screen.getByRole("button", { name: "Install example.managed" }),
  );
  expect(
    await screen.findByRole("button", { name: "Install plugin" }),
  ).toBeEnabled();
});

it.each(["Example Org", bootstrapSource])(
  "keeps reviewing and enables a new plugin when installing empties %s's recommendations",
  async (source) => {
    const { manager, imports } = harness();
    const view = (managed: Policy, plugins: Catalog["plugins"]) => (
      <ManagedPlugins
        plugins={manager as unknown as PluginManager}
        managed={managed.status === "ready" ? { ...managed, source } : managed}
        catalog={catalog(plugins)}
        busy={false}
      />
    );
    const { rerender } = render(view(ready([entry("missing")]), []));
    let dialogAtEnable: HTMLElement | null = null;
    let discardedBeforeEnable = false;
    manager.installImport.mockImplementation(async () => {
      rerender(view(ready([entry("current")]), [installed]));
      return true;
    });
    manager.change.mockImplementation(async () => {
      dialogAtEnable = screen.queryByRole("dialog");
      discardedBeforeEnable = imports.discard.mock.calls.length > 1;
      return true;
    });
    fireEvent.click(
      screen.getByRole("button", {
        name: "Install example.managed",
      }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Install plugin" }),
    );
    await waitFor(() =>
      expect(manager.change).toHaveBeenCalledExactlyOnceWith(
        "enable",
        "example.managed",
      ),
    );
    expect(dialogAtEnable).not.toBeNull();
    expect(discardedBeforeEnable).toBe(false);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(imports.discard).toHaveBeenCalledTimes(1);
  },
);

it("reviews again when the recommendation changes while the review is open", async () => {
  const git = vi
    .fn()
    .mockResolvedValueOnce(preview())
    .mockResolvedValueOnce(preview({ token: "second", commit: other }));
  const { manager, imports } = harness({ git });
  const view = (managed: Policy) => (
    <ManagedPlugins
      plugins={manager as unknown as PluginManager}
      managed={managed}
      catalog={catalog()}
      busy={false}
    />
  );
  const { rerender } = render(view(ready([entry("missing")])));
  fireEvent.click(
    screen.getByRole("button", { name: "Install example.managed" }),
  );
  await screen.findByText(`Commit: ${commit}`);
  rerender(view(ready([entry("missing", { commit: other })])));
  await screen.findByText(`Commit: ${other}`);
  expect(git).toHaveBeenLastCalledWith(
    "https://example.com/plugins",
    "v1",
    undefined,
    { commit: other, path: "dist" },
  );
  expect(imports.discard).toHaveBeenCalledWith("preview");
  fireEvent.click(screen.getByRole("button", { name: "Install plugin" }));
  await waitFor(() =>
    expect(manager.installImport).toHaveBeenCalledExactlyOnceWith(
      "second",
      "dist",
    ),
  );
});

it("cannot install a preview for a recommendation that has since changed", async () => {
  let release: (value: ImportPreview) => void = () => {};
  const git = vi
    .fn()
    .mockResolvedValueOnce(preview())
    .mockReturnValueOnce(
      new Promise<ImportPreview>((done) => (release = done)),
    );
  const { manager } = harness({ git });
  const view = (managed: Policy) => (
    <ManagedPlugins
      plugins={manager as unknown as PluginManager}
      managed={managed}
      catalog={catalog()}
      busy={false}
    />
  );
  const { rerender } = render(view(ready([entry("missing")])));
  fireEvent.click(
    screen.getByRole("button", { name: "Install example.managed" }),
  );
  await screen.findByText(`Commit: ${commit}`);
  rerender(view(ready([entry("missing", { commit: other })])));
  await waitFor(() => expect(git).toHaveBeenCalledTimes(2));
  expect(screen.queryByRole("button", { name: "Install plugin" })).toBeNull();
  expect(manager.installImport).not.toHaveBeenCalled();
  release(preview({ token: "second", commit: other }));
  expect(
    await screen.findByRole("button", { name: "Install plugin" }),
  ).toBeEnabled();
});

it("closes the review when the policy no longer lists the plugin", async () => {
  const { manager, imports } = harness();
  const view = (managed: Policy) => (
    <ManagedPlugins
      plugins={manager as unknown as PluginManager}
      managed={managed}
      catalog={catalog()}
      busy={false}
    />
  );
  const { rerender } = render(view(ready([entry("missing")])));
  fireEvent.click(
    screen.getByRole("button", { name: "Install example.managed" }),
  );
  await screen.findByText(`Commit: ${commit}`);
  rerender(view(ready([])));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(imports.discard).toHaveBeenCalledWith("preview");
  expect(manager.installImport).not.toHaveBeenCalled();
});

it.each(["Example Org", bootstrapSource])(
  "rechecks an open recommendation from %s when a copy is installed",
  async (source) => {
    const { manager, imports } = harness();
    const view = (plugins: Catalog["plugins"]) => (
      <ManagedPlugins
        plugins={manager as unknown as PluginManager}
        managed={{ ...ready([entry("missing")]), source }}
        catalog={catalog(plugins)}
        busy={false}
      />
    );
    const { rerender } = render(view([]));
    fireEvent.click(
      screen.getByRole("button", {
        name: "Install example.managed",
      }),
    );
    await screen.findByRole("switch", { name: "Enable plugin" });
    rerender(view([{ ...installed, enabled: false }]));
    if (source === bootstrapSource) {
      const dialog = await screen.findByRole("dialog", {
        name: "Already installed",
      });
      expect(
        within(dialog).queryByRole("button", { name: "Update" }),
      ).toBeNull();
      expect(manager.installImport).not.toHaveBeenCalled();
      expect(imports.discard).toHaveBeenCalledWith("preview");
      return;
    }
    fireEvent.click(await screen.findByRole("button", { name: "Update" }));
    await waitFor(() => expect(manager.installImport).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(manager.change).not.toHaveBeenCalled();
  },
);

it("rechecks the manager's latest catalog before confirming an install-only recommendation", async () => {
  const { manager } = harness();
  show(manager, { ...ready([entry("missing")]), source: bootstrapSource });
  fireEvent.click(
    screen.getByRole("button", { name: "Install example.managed" }),
  );
  const install = await screen.findByRole("button", { name: "Install plugin" });
  manager.snapshot.mockReturnValue({
    error: null,
    configuration: {
      status: "ready",
      catalog: catalog([{ ...installed, enabled: false }]),
      externalPluginsPaused: false,
    },
  });
  fireEvent.click(install);
  expect(await screen.findByRole("alert")).toHaveTextContent(
    /already installed/i,
  );
  expect(manager.installImport).not.toHaveBeenCalled();
  expect(manager.change).not.toHaveBeenCalled();
});

it("warns about rollback and a revision the plugin already has, as the Add dialog does", async () => {
  const { manager } = harness({
    git: vi.fn(async () =>
      preview({
        candidates: [
          { path: "dist", revision: "old", manifest, publisher: "npub1signer" },
        ],
      }),
    ),
  });
  show(manager, ready([entry("outdated")]), [
    {
      ...installed,
      hasSignature: false,
      rollbackBlockedReason: "Rolling back is blocked by a newer signature",
    },
  ]);
  fireEvent.click(
    screen.getByRole("button", { name: "Review update example.managed" }),
  );
  const dialog = await screen.findByRole("dialog", {
    name: "Update Managed example",
  });
  expect(
    await within(dialog).findByText(
      "You cannot roll back to the unsigned revision after this update.",
    ),
  ).toBeVisible();
  expect(
    within(dialog).getByText(/already matches this revision/),
  ).toBeVisible();
  expect(within(dialog).getByRole("button", { name: "Update" })).toBeEnabled();
});

it("warns when the update keeps a rollback block for an identical revision", async () => {
  const { manager } = harness({
    git: vi.fn(async () =>
      preview({ candidates: [{ path: "dist", revision: "old", manifest }] }),
    ),
  });
  show(manager, ready([entry("outdated")]), [
    {
      ...installed,
      rollbackBlockedReason: "Rolling back is blocked by a newer signature",
    },
  ]);
  fireEvent.click(
    screen.getByRole("button", { name: "Review update example.managed" }),
  );
  expect(
    await screen.findByText("Rolling back is blocked by a newer signature."),
  ).toBeVisible();
});

const artifact = {
  id: "example.managed",
  url: "https://cdn.example.com/example.managed.json",
  sha256: "c".repeat(64),
};
function showRequest(
  manager: unknown,
  plugins: Catalog["plugins"] = [],
  onOpenInstalled?: (id: string) => void,
) {
  const requests = createPluginInstallRequests();
  const outcome = requests.request(artifact, market);
  const id = requests.snapshot()?.id ?? 0;
  const ui = (plugins: Catalog["plugins"]) => (
    <StrictMode>
      <UrlPluginInstallReview
        plugins={manager as PluginManager}
        catalog={catalog(plugins)}
        busy={false}
        source={artifact}
        requester="Market"
        holdReview={requests.holdReview}
        request={{ ...requests, id }}
        returnFocus={() => null}
        onOpenInstalled={onOpenInstalled}
      />
    </StrictMode>
  );
  const { rerender } = render(ui(plugins));
  return {
    requests,
    outcome,
    /** Re-renders with a changed catalog, as the manager's next snapshot would. */
    rerender: (plugins: Catalog["plugins"]) => rerender(ui(plugins)),
  };
}
/** `installed`, recorded as installed from a Git repository. */
const fromGit = {
  ...installed,
  updateSource: {
    repository: "https://example.com/plugins",
    reference: "v1",
    path: "dist",
  },
};
/** `installed`, recorded as installed from a local folder. */
const fromFolder = {
  ...installed,
  updateSource: { root: "/plugins/example", path: "." },
};

it("reviews a plugin's URL install request and reports the install", async () => {
  const { manager, git } = harness();
  const url = vi.fn(async () =>
    preview({
      commit: null,
      candidates: [{ path: ".", revision: artifact.sha256, manifest }],
    }),
  );
  Object.assign(manager.imports, { url });
  const { requests, outcome } = showRequest(manager);
  const dialog = await screen.findByRole("dialog", {
    name: "Review Managed example Plugin access",
  });
  expect(
    await within(dialog).findByText(`SHA-256: ${artifact.sha256}`),
  ).toBeVisible();
  expect(url).toHaveBeenCalledExactlyOnceWith(artifact.url, artifact.sha256);
  expect(git).not.toHaveBeenCalled();
  await expect(requests.request(artifact, market)).resolves.toBe("unavailable");
  fireEvent.click(
    within(dialog).getByRole("button", { name: "Install plugin" }),
  );
  await expect(outcome).resolves.toBe("installed");
  expect(manager.installImport).toHaveBeenCalledExactlyOnceWith("preview", ".");
});

it("cancels a plugin's URL install request when its review closes", async () => {
  const { manager, imports } = harness();
  Object.assign(manager.imports, {
    url: vi.fn(async () =>
      preview({
        commit: null,
        candidates: [{ path: ".", revision: artifact.sha256, manifest }],
      }),
    ),
  });
  const { outcome } = showRequest(manager, [
    {
      ...installed,
      updateSource: { url: "https://cdn.example.com/old.json", sha256: "d" },
    },
  ]);
  const dialog = await screen.findByRole("dialog");
  await within(dialog).findByRole("button", { name: "Update" });
  fireEvent.keyDown(dialog, { key: "Escape" });
  await expect(outcome).resolves.toBe("cancelled");
  expect(imports.discard).toHaveBeenCalledWith("preview");
  expect(manager.installImport).not.toHaveBeenCalled();
});

it.each([true, false])(
  "reviews a Git-to-URL update without removing or changing enabled=%s",
  async (enabled) => {
    const user = userEvent.setup();
    const { manager } = harness();
    Object.assign(manager.imports, {
      url: vi.fn(async () =>
        preview({
          commit: null,
          candidates: [{ path: ".", revision: artifact.sha256, manifest }],
        }),
      ),
    });
    const { outcome } = showRequest(manager, [{ ...fromGit, enabled }]);
    const dialog = await screen.findByRole("dialog", {
      name: "Update Managed example",
    });
    expect(
      await within(dialog).findByText(
        /switches this plugin from Git to a packaged download/,
      ),
    ).toBeVisible();
    expect(within(dialog).getByText(artifact.url)).toBeVisible();
    expect(manager.installImport).not.toHaveBeenCalled();
    expect(manager.change).not.toHaveBeenCalled();
    if (!enabled)
      expect(
        within(dialog).getByText("This plugin will stay disabled."),
      ).toBeVisible();
    await user.click(within(dialog).getByRole("button", { name: "Update" }));
    await expect(outcome).resolves.toBe("updated");
    expect(manager.installImport).toHaveBeenCalledExactlyOnceWith(
      "preview",
      ".",
    );
    expect(manager.change).not.toHaveBeenCalled();
  },
);

it.each([
  { updateSource: fromFolder.updateSource, label: "/plugins/example" },
  { updateSource: null, label: "an unknown source" },
])(
  "refuses a URL install request over $label before downloading it",
  async ({ updateSource, label }) => {
    const { manager } = harness();
    const url = vi.fn(async () =>
      preview({
        commit: null,
        candidates: [{ path: ".", revision: artifact.sha256, manifest }],
      }),
    );
    Object.assign(manager.imports, { url });
    const onOpenInstalled = vi.fn();
    const { outcome } = showRequest(
      manager,
      [{ ...installed, updateSource }],
      onOpenInstalled,
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Already installed",
    });
    expect(dialog).toHaveAccessibleDescription(
      `Requested by Market. Installed example is already installed from ${label}; remove it first to install it from ${artifact.url}.`,
    );
    expect(within(dialog).queryByRole("button", { name: "Update" })).toBeNull();
    expect(
      within(dialog).queryByRole("button", { name: "Try again" }),
    ).toBeNull();
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Open plugin" }),
    );
    expect(onOpenInstalled).toHaveBeenCalledExactlyOnceWith(manifest.id);
    await expect(outcome).resolves.toBe("cancelled");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(url).not.toHaveBeenCalled();
    expect(manager.installImport).not.toHaveBeenCalled();
  },
);

it("refuses a link's URL install over a plugin installed from a folder without naming a requester", async () => {
  const { manager } = harness();
  const url = vi.fn();
  Object.assign(manager.imports, { url });
  render(
    <UrlPluginInstallReview
      plugins={manager as unknown as PluginManager}
      catalog={catalog([fromFolder])}
      busy={false}
      source={artifact}
      requester="A link"
      returnFocus={() => null}
    />,
  );
  expect(
    await screen.findByRole("dialog", { name: "Already installed" }),
  ).toHaveAccessibleDescription(
    `Installed example is already installed from /plugins/example; remove it first to install it from ${artifact.url}.`,
  );
  expect(url).not.toHaveBeenCalled();
});

it("installs, rather than updates, once the conflicting plugin is removed while its refusal is open", async () => {
  const { manager } = harness();
  const url = vi.fn(async () =>
    preview({
      commit: null,
      candidates: [{ path: ".", revision: artifact.sha256, manifest }],
    }),
  );
  Object.assign(manager.imports, { url });
  const { outcome, rerender } = showRequest(manager, [fromFolder]);
  await screen.findByRole("dialog", { name: "Already installed" });
  expect(url).not.toHaveBeenCalled();
  rerender([]);
  const dialog = await screen.findByRole("dialog", {
    name: "Review Managed example Plugin access",
  });
  expect(url).toHaveBeenCalledExactlyOnceWith(artifact.url, artifact.sha256);
  fireEvent.click(
    within(dialog).getByRole("button", { name: "Install plugin" }),
  );
  await expect(outcome).resolves.toBe("installed");
  expect(manager.installImport).toHaveBeenCalledExactlyOnceWith("preview", ".");
  expect(manager.change).toHaveBeenCalledExactlyOnceWith("enable", manifest.id);
});

it("shows a packaged policy that is still loading", () => {
  const { manager } = harness();
  show(manager, { status: "loading", url: "https://plugins.example/p.json" });
  expect(screen.getByRole("heading")).toHaveTextContent("Recommended plugins");
  expect(screen.getByRole("status")).toHaveTextContent(
    "Loading the recommended plugin list",
  );
  expect(manager.refreshManaged).not.toHaveBeenCalled();
});

it("explains a failed first fetch, retries on request, then shows the recovered policy", async () => {
  const { manager } = harness();
  const failed: Policy = {
    status: "unavailable",
    url: "https://plugins.example/p.json",
    reason: "HTTP 503 Service Unavailable",
  };
  const view = show(manager, failed, [], { strict: true });
  expect(
    screen.getByRole("heading", { name: "Recommended plugins unavailable" }),
  ).toBeInTheDocument();
  expect(screen.getByRole("status")).toHaveTextContent(
    "Buzz couldn’t load the recommended plugin list from https://plugins.example/p.json. HTTP 503 Service Unavailable",
  );
  expect(manager.refreshManaged).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(manager.refreshManaged).toHaveBeenCalledTimes(1);

  view.rerender(
    <StrictMode>
      <ManagedPlugins
        plugins={manager as unknown as PluginManager}
        managed={ready([entry("missing")])}
        catalog={catalog()}
        busy={false}
      />
    </StrictMode>,
  );
  expect(
    screen.getByRole("heading", { name: "Recommended by Example Org" }),
  ).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  expect(manager.refreshManaged).toHaveBeenCalledTimes(1);
});

it("disables Retry and waits to retry while plugin storage is busy", () => {
  const { manager } = harness();
  show(
    manager,
    {
      status: "unavailable",
      url: "https://plugins.example/p.json",
      reason: "offline",
    },
    [],
    { busy: true },
  );
  expect(screen.getByRole("button", { name: "Retry" })).toBeDisabled();
  expect(manager.refreshManaged).not.toHaveBeenCalled();
});

it("offers a manual URL entry's Git-to-URL move as a review in place", async () => {
  const { manager } = harness();
  Object.assign(manager.imports, {
    url: vi.fn(async () =>
      preview({
        commit: null,
        candidates: [{ path: ".", revision: artifact.sha256, manifest }],
      }),
    ),
  });
  show(
    manager,
    ready([{ ...artifact, state: "outdated", install: "manual" }]),
    [fromGit],
  );
  expect(screen.queryByText(/Installed from a different source/)).toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: "Review update example.managed" }),
  );
  const dialog = await screen.findByRole("dialog");
  expect(
    await within(dialog).findByText(
      /switches this plugin from Git to a packaged download/,
    ),
  ).toBeVisible();
  expect(manager.change).not.toHaveBeenCalled();
});

it("shows added agentEnv access instead of no-op copy when reviewing a same-revision managed pin", async () => {
  const withAgentEnv = (agentEnv: boolean) => ({
    ...manifest,
    host: {
      processes: [{ id: "agent", program: "example-agent", agentEnv }],
    },
  });
  const installedCalls: Array<readonly [string, string]> = [];
  const manager = {
    imports: {
      url: async () =>
        preview({
          commit: null,
          candidates: [
            {
              path: ".",
              revision: artifact.sha256,
              manifest: withAgentEnv(true),
            },
          ],
        }),
      discard: async () => {},
    },
    installImport: async (token: string, path: string) => {
      installedCalls.push([token, path]);
      return true;
    },
    change: async () => true,
    refreshManaged: async () => true,
    snapshot: () => ({
      error: null as string | null,
      configuration: {
        status: "ready" as const,
        catalog: catalog(),
        externalPluginsPaused: false,
      },
    }),
  };
  show(manager, ready([{ ...artifact, state: "outdated" }]), [
    {
      ...installed,
      revision: artifact.sha256,
      manifest: withAgentEnv(false),
      updateSource: { url: artifact.url, sha256: artifact.sha256 },
    },
  ]);
  expect(screen.getByText(/Access review required\./)).toBeVisible();
  expect(screen.queryByText(/Update recommended\./)).toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: "Review update example.managed" }),
  );
  const dialog = await screen.findByRole("dialog");
  expect(
    await within(dialog).findByText(/Start example-agent\s*\(changed\)/i),
  ).toBeVisible();
  expect(within(dialog).queryByText(/keeps the plugin as it is/i)).toBeNull();
  fireEvent.click(within(dialog).getByRole("button", { name: "Update" }));
  await waitFor(() => expect(installedCalls).toEqual([["preview", "."]]));
});

it("keeps Update disabled on desktop until device-wide variable names load when an update grants agentEnv to a new process", async () => {
  const baseProcesses = (helperAgentEnv: boolean) => ({
    ...manifest,
    host: {
      processes: [
        { id: "agent", program: "example-agent", agentEnv: true },
        { id: "helper", program: "example-helper", agentEnv: helperAgentEnv },
      ],
    },
  });
  const manager = {
    imports: {
      url: async () =>
        preview({
          commit: null,
          candidates: [
            {
              path: ".",
              revision: artifact.sha256,
              manifest: baseProcesses(true),
            },
          ],
        }),
      discard: async () => {},
    },
    installImport: async () => true,
    change: async () => true,
    refreshManaged: async () => true,
    snapshot: () => ({
      error: null as string | null,
      configuration: {
        status: "ready" as const,
        catalog: catalog(),
        externalPluginsPaused: false,
      },
    }),
  };
  type TauriGlobal = typeof globalThis & {
    isTauri?: boolean;
    __TAURI_INTERNALS__?: {
      invoke: (command: string, args?: unknown) => Promise<unknown>;
    };
  };
  let resolveEnv!: (value: unknown) => void;
  let rejectEnv!: (reason: unknown) => void;
  const host = globalThis as TauriGlobal;
  host.isTauri = true;
  host.__TAURI_INTERNALS__ = {
    invoke: (command: string) =>
      command === "agent_env_status"
        ? new Promise((resolve, reject) => {
            resolveEnv = resolve;
            rejectEnv = reject;
          })
        : Promise.resolve(null),
  };
  try {
    show(manager, ready([{ ...artifact, state: "outdated" }]), [
      {
        ...installed,
        revision: artifact.sha256,
        manifest: baseProcesses(false),
        updateSource: { url: artifact.url, sha256: artifact.sha256 },
      },
    ]);
    fireEvent.click(
      screen.getByRole("button", { name: "Review update example.managed" }),
    );
    const gatedDialog = await screen.findByRole("dialog");
    const updateButton = within(gatedDialog).getByRole("button", {
      name: "Update",
    });
    expect(updateButton).toBeDisabled();
    await act(async () => {
      rejectEnv(new Error("Credential store locked"));
    });
    const alert = await within(gatedDialog).findByRole("alert");
    expect(updateButton).toBeDisabled();
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    await act(async () => {
      resolveEnv({ names: ["SHARED_KEY"] });
    });
    await waitFor(() => expect(updateButton).toBeEnabled());
    expect(gatedDialog).toHaveTextContent(/\(device-wide: SHARED_KEY\)/);
  } finally {
    delete host.isTauri;
    delete host.__TAURI_INTERNALS__;
  }
});
