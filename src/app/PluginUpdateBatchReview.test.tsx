// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { Context } from "@deepseek-ai/cordis";
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import {
  createPluginInstallCore,
  createPluginInstallerService,
  createPluginInstallRequests,
} from "../plugins/installer";
import type { PluginManager } from "../plugins/manager";
import { issuedOwner } from "../plugins/provenance";
import type {
  GitScope,
  ImportPreview,
  PluginInfo,
  PluginRelease,
  ReviewedGitUpdate,
  ReviewedUrlUpdate,
  StorageResult,
} from "../plugins/types";
import { PluginUpdateBatchReview } from "./PluginUpdateBatchReview";

const old = "a".repeat(64);
const target = "b".repeat(64);
const source = "https://plugins.example.org";
const plugin = (slug: string, name: string): PluginInfo => ({
  manifest: { id: `example.${slug}`, name, apiVersion: 1 },
  source: "external",
  updateSource: { url: `${source}/${slug}-old.json`, sha256: old },
  revision: old,
  previous: null,
  enabled: false,
  reloadable: false,
  error: null,
});
const marketplace = plugin("market", "Example Market");
const notes = plugin("notes", "Notes");
const boards = plugin("boards", "Boards");
const signed = { ...plugin("signed", "Signed"), hasSignature: true };
const clock = plugin("clock", "Clock");
const command = { id: "sample", program: "sample-tool", args: [] };
const shared = plugin("shared", "Shared lists");
shared.manifest = {
  ...shared.manifest,
  host: {
    commands: [
      {
        ...command,
        artifact: { path: "bin/sample-tool", sha256: "c".repeat(64) },
      },
    ],
  },
};
const weather = plugin("weather", "Weather");
const offer = ({ manifest }: PluginInfo) => ({
  id: manifest.id,
  url: `${source}/${manifest.id}-next.json`,
  sha256: target,
  installedSha256: old,
});
const repository = "https://git.example.org/plugins.git";
const gitPlugin = (slug: string, name: string): PluginInfo => ({
  ...plugin(slug, name),
  updateSource: {
    repository,
    reference: `releases/${slug}/one`,
    path: ".",
    commit: "1".repeat(40),
  },
  publisher: "f".repeat(64),
});
const tasks = gitPlugin("tasks", "Tasks");
const lists = gitPlugin("lists", "Lists");
const gitOffer = ({ manifest }: PluginInfo, path?: string) => ({
  id: manifest.id,
  repository,
  reference: `releases/${manifest.id}/two`,
  ...(path === undefined ? {} : { path }),
  commit: "2".repeat(40),
  installedRevision: old,
});
const initial = [
  marketplace,
  notes,
  boards,
  clock,
  shared,
  weather,
  signed,
  tasks,
  lists,
];

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Missing test fixture value");
  return value;
}

function setup(
  candidateManifest?: (installed: PluginInfo) => PluginInfo["manifest"],
  gitRelease?: (installed: PluginInfo) => Required<PluginRelease>,
) {
  const state: ReturnType<PluginManager["snapshot"]> = {
    configuration: {
      status: "ready",
      externalPluginsPaused: false,
      catalog: {
        profile: "test",
        location: "test",
        plugins: [...initial],
      },
    },
    hostOwned: [],
    activation: {},
    busy: false,
    error: null,
    refreshError: null,
  };
  const requests = createPluginInstallRequests();
  let pending: ImportPreview | undefined;
  const url = vi.fn(
    async (url: string, sha256: string, review: ReviewedUrlUpdate) => {
      if (pending) throw new Error("An earlier preview still owns the slot");
      const installed = required(
        initial.find(({ manifest }) => manifest.id === review.id),
      );
      if (installed === weather) throw new Error("Needs a newer Buzz");
      pending = {
        token: `preview-${crypto.randomUUID()}`,
        source: url,
        commit: null,
        warnings: [],
        candidates: [
          {
            path: ".",
            revision: sha256,
            manifest: candidateManifest
              ? candidateManifest(installed)
              : installed === shared
                ? { ...installed.manifest, host: { commands: [command] } }
                : installed.manifest,
          },
        ],
      };
      return pending;
    },
  );
  const git = vi.fn(
    async (
      repository: string,
      reference: string,
      _authorization: undefined,
      scope: GitScope,
      review: ReviewedGitUpdate,
    ) => {
      if (pending) throw new Error("An earlier preview still owns the slot");
      const installed = required(
        initial.find(({ manifest }) => manifest.id === review.id),
      );
      pending = {
        token: `preview-${crypto.randomUUID()}`,
        source: `${repository}#${reference}`,
        commit: required(scope.commit),
        warnings: [],
        candidates: [
          {
            path: required(scope.path),
            revision: target,
            publisher: installed.publisher ?? null,
            ...gitRelease?.(installed),
            manifest: installed.manifest,
          },
        ],
      };
      return pending;
    },
  );
  const discard = vi.fn(async (token: string) => {
    if (pending?.token === token) pending = undefined;
  });
  const installImport = vi.fn(async (token: string) => {
    const preview = pending;
    if (preview?.token !== token || state.configuration.status !== "ready")
      return false;
    const candidate = required(preview.candidates[0]);
    state.configuration.catalog.plugins =
      state.configuration.catalog.plugins.map((p) =>
        p.manifest.id === candidate.manifest.id
          ? {
              ...p,
              manifest: candidate.manifest,
              revision: candidate.revision,
              updateSource: preview.commit
                ? {
                    repository,
                    reference: required(preview.source.split("#")[1]),
                    path: candidate.path,
                    commit: preview.commit,
                  }
                : {
                    url: preview.source,
                    sha256: candidate.revision,
                  },
            }
          : p,
      );
    if (candidate.manifest.id === shared.manifest.id)
      state.activation[shared.manifest.id] = {
        revision: target,
        status: "failed",
        error: "Couldn't start this fixture.",
      };
    return true;
  });
  const readCurrentConfiguration = vi.fn(
    async (): Promise<StorageResult | undefined> =>
      state.configuration.status === "loading"
        ? undefined
        : state.configuration,
  );
  const manager = {
    snapshot: () => state,
    readCurrentConfiguration,
    imports: { url, git, discard },
    installImport,
    subscribe: () => () => {},
  } as unknown as PluginManager;
  const root = new Context();
  createPluginInstallerService(root, {
    core: createPluginInstallCore({
      plugins: manager,
      requests,
      openPlugins: vi.fn(),
    }),
  });
  const owner = { id: marketplace.manifest.id, revision: old };
  async function openCaller(issued = true) {
    let installer: typeof root.pluginInstaller | undefined;
    const fiber = root
      .extend({ pluginOwner: issued ? issuedOwner(owner) : { ...owner } })
      .plugin((ctx) => {
        installer = ctx.reflect.get("pluginInstaller");
      });
    await fiber.await();
    return { installer: required(installer), dispose: () => fiber.dispose() };
  }
  return {
    requests,
    root,
    state,
    readCurrentConfiguration,
    openCaller,
    url,
    git,
    discard,
    installImport,
    render: () =>
      render(
        <PluginUpdateBatchReview
          batch={requests.urlUpdates}
          state={state}
          onUpdated={vi.fn()}
        />,
      ),
  };
}

afterEach(cleanup);

it("declines oversized, duplicate, or malformed batches before opening a review", async () => {
  const f = setup();
  f.render();
  const { installer } = await f.openCaller();
  const request = required(installer.requestUpdateBatch);
  const withResults = required(installer.requestUpdateBatchWithResults);
  const oversized = Array.from({ length: 33 }, (_, index) => {
    const id = `example.plugin-${index}`;
    return { ...offer(notes), id, url: `${source}/${id}.json` };
  });
  for (const offers of [
    oversized,
    [offer(notes), offer(notes)],
    [offer(notes), { ...offer(weather), sha256: "invalid-digest" }],
  ]) {
    await expect(request(offers)).resolves.toBe("unavailable");
    await expect(withResults(offers)).resolves.toEqual({
      outcome: "unavailable",
    });
  }
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(f.url).not.toHaveBeenCalled();
  await f.root.fiber.dispose();
});

it("reviews one exact set, leaves new access unchecked with Select all, and continues after a selected row fails", async () => {
  const f = setup();
  const user = userEvent.setup();
  const { installer } = await f.openCaller();
  const { installer: unissued } = await f.openCaller(false);
  expect(unissued.requestUpdateBatch).toBeUndefined();
  expect(unissued.requestUpdateBatchWithResults).toBeUndefined();
  f.render();
  const request = required(installer.requestUpdateBatchWithResults);
  let result!: ReturnType<typeof request>;
  await act(async () => {
    result = request([
      offer(notes),
      offer(boards),
      offer(marketplace),
      offer(signed),
      { ...offer(clock), sha256: old.toUpperCase() },
      {
        ...offer(shared),
        sha256: target.toUpperCase(),
        installedSha256: old.toUpperCase(),
      },
      offer(weather),
    ]);
  });
  const dialog = within(
    await screen.findByRole("dialog", { name: "Select plugin updates" }),
  );
  expect(
    dialog.getByRole("button", { name: "Update 0 plugins" }),
  ).toBeDisabled();
  for (const name of ["Weather", "Example Market", "Clock", "Signed"]) {
    expect(dialog.getByRole("checkbox", { name })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  }
  expect(dialog.getByText("Needs a newer Buzz")).toBeVisible();
  expect(dialog.getByText(/can't request its own update/)).toBeVisible();
  expect(dialog.getByText(/package is already installed/)).toBeVisible();
  const previewed = f.url.mock.calls.map(([, , review]) => review.id);
  expect(previewed).not.toContain(marketplace.manifest.id);
  expect(previewed).not.toContain(signed.manifest.id);
  expect(previewed).not.toContain(clock.manifest.id);
  expect(
    dialog.getByText(/Save unfinished forms and stop active plugin workers/),
  ).toBeVisible();
  await user.click(
    dialog.getByRole("button", { name: /Run sample-tool \(changed\)/ }),
  );
  await waitFor(() => {
    expect(dialog.getByText("bin/sample-tool")).toBeVisible();
    expect(
      dialog.getByText(
        "Buzz resolves the program without an executable hash pin.",
      ),
    ).toBeVisible();
  });
  await user.click(dialog.getByRole("checkbox", { name: "Select all" }));
  expect(
    dialog.getByRole("checkbox", { name: "Shared lists" }),
  ).not.toBeChecked();
  await user.click(dialog.getByRole("checkbox", { name: "Boards" }));
  await user.click(dialog.getByRole("checkbox", { name: "Shared lists" }));
  expect(f.installImport).not.toHaveBeenCalled();
  f.url.mockRejectedValueOnce(new Error("The installed plugin changed"));
  await user.click(dialog.getByRole("button", { name: "Update 2 plugins" }));
  const results = within(
    await screen.findByRole("dialog", { name: "Plugin update results" }),
  );
  expect(
    results.getByText("Not updated. The installed plugin changed"),
  ).toBeVisible();
  expect(results.getByText(/Updated, but couldn't start/)).toBeVisible();
  expect(results.queryByText("Boards")).not.toBeInTheDocument();
  expect(f.installImport).toHaveBeenCalledTimes(1);
  expect(f.url).toHaveBeenLastCalledWith(offer(shared).url, target, {
    id: shared.manifest.id,
    installed: shared.updateSource,
    sha256: target,
  });
  await user.click(results.getByRole("button", { name: "Done" }));
  await expect(result).resolves.toEqual({
    outcome: "completed",
    updatedIds: [shared.manifest.id],
  });
  await f.root.fiber.dispose();
});

it.each([
  "unchanged",
  "different source",
  "target package",
  "unavailable",
] as const)(
  "reports a failed install using the native readback when it is %s",
  async (readback) => {
    const f = setup();
    const { installer } = await f.openCaller();
    f.render();
    const request = required(installer.requestUpdateBatchWithResults);
    let outcome!: ReturnType<typeof request>;
    await act(async () => {
      outcome = request([offer(notes)]);
    });
    const configuration = f.state.configuration;
    if (configuration.status !== "ready")
      throw new Error("Missing fixture catalog");
    if (readback === "unavailable") {
      f.readCurrentConfiguration.mockResolvedValueOnce(undefined);
    } else if (readback !== "unchanged") {
      const atTarget = readback === "target package";
      f.readCurrentConfiguration.mockResolvedValueOnce({
        ...configuration,
        catalog: {
          ...configuration.catalog,
          plugins: configuration.catalog.plugins.map((p) =>
            p === notes
              ? {
                  ...p,
                  revision: atTarget ? target : old,
                  updateSource: atTarget
                    ? { url: offer(notes).url, sha256: target }
                    : { url: `${source}/replacement.json`, sha256: old },
                }
              : p,
          ),
        },
      });
    }
    f.installImport.mockImplementationOnce(async () => {
      f.state.error = "The managed policy pins a different version.";
      return false;
    });
    const dialog = within(
      await screen.findByRole("dialog", { name: "Select plugin updates" }),
    );
    const user = userEvent.setup();
    await user.click(dialog.getByRole("checkbox", { name: "Notes" }));
    await user.click(dialog.getByRole("button", { name: "Update 1 plugin" }));
    const results = within(
      await screen.findByRole("dialog", { name: "Plugin update results" }),
    );
    const status =
      readback === "unchanged" ? "Not updated" : "Update not confirmed";
    expect(
      results.getByText(
        `${status}. The managed policy pins a different version.`,
      ),
    ).toBeVisible();
    await user.click(results.getByRole("button", { name: "Done" }));
    await expect(outcome).resolves.toEqual({
      outcome: "completed",
      updatedIds: [],
    });
    await f.root.fiber.dispose();
  },
);

it.each(["review", "updating"] as const)(
  "settles and releases the review after a host listener throws during %s and cleanup",
  async (stage) => {
    const f = setup();
    const logError = vi.spyOn(console, "error").mockImplementation(() => {});
    let reviewing!: () => void;
    const review = new Promise<void>((resolve) => {
      reviewing = resolve;
    });
    const unsubscribe = f.requests.urlUpdates.subscribe(() => {
      const view = f.requests.urlUpdates.snapshot();
      if (
        !view ||
        (view.stage === stage &&
          (view.stage !== "updating" || view.position === 2))
      )
        throw new Error("Fixture listener failed");
      if (view.stage === "review") reviewing();
    });
    try {
      const { installer } = await f.openCaller();
      const outcome = required(installer.requestUpdateBatchWithResults)([
        offer(notes),
        offer(boards),
      ]);
      if (stage === "updating") {
        await review;
        f.requests.urlUpdates.confirm([notes.manifest.id, boards.manifest.id]);
      }
      await expect(outcome).resolves.toEqual(
        stage === "review"
          ? { outcome: "unavailable" }
          : { outcome: "completed", updatedIds: [notes.manifest.id] },
      );
      expect(f.requests.urlUpdates.snapshot()).toBeUndefined();
      expect(f.installImport).toHaveBeenCalledTimes(stage === "review" ? 0 : 1);
      const release = f.requests.tryHoldReview();
      expect(release).toBeTypeOf("function");
      release?.();
    } finally {
      unsubscribe();
      logError.mockRestore();
      await f.root.fiber.dispose();
    }
  },
);

it("releases a cancelled request only after its native preview settles, without writing or starting a sibling", async () => {
  const f = setup();
  const firstPreview = required(f.url.getMockImplementation());
  let resolvePreview!: () => void;
  const delayed = new Promise<void>((resolve) => {
    resolvePreview = resolve;
  });
  f.url.mockImplementationOnce(async (...args) => {
    await delayed;
    return firstPreview(...args);
  });
  f.render();
  const { installer } = await f.openCaller();
  const request = required(installer.requestUpdateBatchWithResults);
  let outcome!: ReturnType<typeof request>;
  act(() => {
    outcome = request([offer(notes), offer(boards)]);
  });
  const dialog = within(
    await screen.findByRole("dialog", { name: "Select plugin updates" }),
  );
  try {
    expect(dialog.getByRole("status")).toHaveTextContent("1 of 2");
    await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await expect(request([offer(notes)])).resolves.toEqual({
      outcome: "unavailable",
    });
    expect(f.requests.tryHoldReview()).toBeUndefined();
  } finally {
    await act(async () => {
      resolvePreview();
      await outcome;
    });
  }
  await expect(outcome).resolves.toEqual({ outcome: "cancelled" });
  expect(f.url).toHaveBeenCalledTimes(1);
  expect(f.discard).toHaveBeenCalledTimes(1);
  expect(f.installImport).not.toHaveBeenCalled();
  const release = f.requests.tryHoldReview();
  expect(release).toBeTypeOf("function");
  release?.();
  await f.root.fiber.dispose();
});

it.each(["requester", "host"] as const)(
  "settles a native write and handles %s teardown without losing the review lease early",
  async (ending) => {
    const f = setup();
    const { installer, dispose } = await f.openCaller();
    const ui = f.render();
    const request =
      ending === "host"
        ? required(installer.requestUpdateBatchWithResults)
        : required(installer.requestUpdateBatch);
    let outcome!: ReturnType<typeof request>;
    await act(async () => {
      outcome = request([offer(notes), offer(boards)]);
    });
    const dialog = within(
      await screen.findByRole("dialog", { name: "Select plugin updates" }),
    );
    const user = userEvent.setup();
    await user.click(dialog.getByRole("checkbox", { name: "Select all" }));
    const nativeInstall = required(f.installImport.getMockImplementation());
    let finishWrite!: () => void;
    const writing = new Promise<void>((resolve) => {
      finishWrite = resolve;
    });
    f.installImport.mockImplementationOnce(async (token) => {
      await writing;
      return nativeInstall(token);
    });
    try {
      await user.click(
        dialog.getByRole("button", { name: "Update 2 plugins" }),
      );
      await screen.findByText(/Updating Notes/);
      expect(f.installImport).toHaveBeenCalledTimes(1);
      if (ending === "host") ui.unmount();
      else
        await act(async () => {
          await dispose();
        });
      expect(f.requests.tryHoldReview()).toBeUndefined();
    } finally {
      await act(async () => {
        finishWrite();
      });
    }
    if (ending === "requester") {
      const results = within(
        await screen.findByRole("dialog", { name: "Plugin update results" }),
      );
      expect(results.getAllByText("Updated.")).toHaveLength(2);
      await user.click(results.getByRole("button", { name: "Done" }));
    }
    await expect(outcome).resolves.toEqual(
      ending === "host"
        ? { outcome: "completed", updatedIds: [notes.manifest.id] }
        : "completed",
    );
    expect(f.installImport).toHaveBeenCalledTimes(ending === "host" ? 1 : 2);
    await f.root.fiber.dispose();
  },
);

it("waits for saved device-wide variable names before enabling batch updates that add agentEnv", async () => {
  const f = setup((installed) =>
    installed === shared
      ? {
          ...installed.manifest,
          host: {
            processes: [
              { id: "agent", program: "example-agent", agentEnv: true },
            ],
          },
        }
      : installed.manifest,
  );
  const { installer } = await f.openCaller();
  type TauriGlobal = typeof globalThis & {
    isTauri?: boolean;
    __TAURI_INTERNALS__?: {
      invoke: (command: string, args?: unknown) => Promise<unknown>;
    };
  };
  let resolveEnv!: (value: unknown) => void;
  const host = globalThis as TauriGlobal;
  host.isTauri = true;
  host.__TAURI_INTERNALS__ = {
    invoke: (command: string) =>
      command === "agent_env_status"
        ? new Promise((resolve) => {
            resolveEnv = resolve;
          })
        : Promise.resolve(null),
  };
  try {
    f.render();
    const request = required(installer.requestUpdateBatch);
    await act(async () => {
      void request([offer(shared)]);
    });
    const dialog = within(
      await screen.findByRole("dialog", { name: "Select plugin updates" }),
    );
    const user = userEvent.setup();
    await user.click(dialog.getByRole("checkbox", { name: "Shared lists" }));
    const confirm = dialog.getByRole("button", { name: "Update 1 plugin" });
    expect(confirm).toBeDisabled();
    await act(async () => {
      resolveEnv({ names: ["BATCH_KEY"] });
    });
    await waitFor(() => expect(confirm).toBeEnabled());
    await user.click(dialog.getByRole("button", { name: "Cancel" }));
  } finally {
    delete host.isTauri;
    delete host.__TAURI_INTERNALS__;
    await f.root.fiber.dispose();
  }
});

it("updates a Git install to the offered commit from its own repository and folder", async () => {
  const f = setup();
  const user = userEvent.setup();
  const { installer } = await f.openCaller();
  f.render();
  expect(installer.updateBatchSources).toContain("git");
  const request = required(installer.requestUpdateBatchWithResults);
  let result!: ReturnType<typeof request>;
  await act(async () => {
    result = request([
      gitOffer(tasks),
      gitOffer(notes),
      gitOffer(lists, "dist"),
    ]);
  });
  const dialog = within(
    await screen.findByRole("dialog", { name: "Select plugin updates" }),
  );
  // A download install can't take a Git offer.
  expect(dialog.getByRole("checkbox", { name: "Notes" })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  expect(dialog.getByText(/different folder/)).toBeVisible();
  expect(f.git).toHaveBeenCalledTimes(1);
  expect(f.git.mock.calls[0]?.[4]).toEqual({
    id: tasks.manifest.id,
    installed: tasks.updateSource,
    installedRevision: old,
  });
  await user.click(dialog.getByRole("checkbox", { name: "Select all" }));
  await user.click(dialog.getByRole("button", { name: "Update 1 plugin" }));
  const results = within(
    await screen.findByRole("dialog", { name: "Plugin update results" }),
  );
  expect(results.getByText("Updated.")).toBeVisible();
  await user.click(results.getByRole("button", { name: "Done" }));
  await expect(result).resolves.toEqual({
    outcome: "completed",
    updatedIds: [tasks.manifest.id],
  });
  expect(
    f.state.configuration.status === "ready" &&
      f.state.configuration.catalog.plugins.find(
        (p) => p.manifest.id === tasks.manifest.id,
      )?.updateSource,
  ).toEqual({
    repository,
    reference: `releases/${tasks.manifest.id}/two`,
    path: ".",
    commit: "2".repeat(40),
  });
  await f.root.fiber.dispose();
});

it("offers a Git update that only changes the publisher signature", async () => {
  const signedBy = "a".repeat(64);
  // Same artifact bytes: Lists gains a new signature, Tasks gets nothing new.
  const f = setup(undefined, ({ manifest, revision, publisher }) => ({
    revision,
    publisher:
      manifest.id === lists.manifest.id ? signedBy : (publisher ?? null),
  }));
  const user = userEvent.setup();
  const { installer } = await f.openCaller();
  f.render();
  const request = required(installer.requestUpdateBatchWithResults);
  await act(async () => {
    void request([gitOffer(tasks), gitOffer(lists)]);
  });
  const dialog = within(
    await screen.findByRole("dialog", { name: "Select plugin updates" }),
  );
  expect(dialog.getByRole("checkbox", { name: "Tasks" })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  expect(dialog.getByText("This release is already installed.")).toBeVisible();
  await user.click(dialog.getByRole("checkbox", { name: "Select all" }));
  await user.click(dialog.getByRole("button", { name: "Update 1 plugin" }));
  const results = within(
    await screen.findByRole("dialog", { name: "Plugin update results" }),
  );
  expect(results.getByText("Updated.")).toBeVisible();
  await f.root.fiber.dispose();
});
