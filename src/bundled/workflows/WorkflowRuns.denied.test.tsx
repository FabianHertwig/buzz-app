// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createWorkflows } from "../../features/workflows/capability";
import { workflowHost } from "../../features/workflows/http";
import { WorkflowRuns } from "./WorkflowRuns";
import { fixtureDefinition, fixtureRun, fixtureViewer } from "./fixtures";
import {
  RUNS_ACTIVE_POLL_MS,
  RUNS_SETTLED_POLL_MS,
} from "./useWorkflowRunList";

const NO_ACCESS =
  "You don’t have access to this workflow’s runs. Retry with Refresh runs.";
const UNAVAILABLE = "Workflow unavailable. Retry with Refresh runs.";
const OUT_OF_DATE =
  "Some older runs couldn’t be updated, so their statuses may be out of date. Retrying automatically.";
/** The relay's two refusals of a run read and the line each leaves. It answers
 * 404 both for a workflow that does not exist and for one this person may no
 * longer read, so that line gives no reason. */
const REFUSALS = [
  [403, NO_ACCESS],
  [404, UNAVAILABLE],
] as const;
const NEWEST = "newest";
type Status = "completed" | "running";
const runId = (name: string) => `${fixtureRun.id.slice(0, -1)}${name}`;
/** The session's real capability over a relay answering in pages of two. The
 * person's local membership never changes: `canAccess` stays true while the
 * relay answers `status(page)`, so a 403 or 404 here is the relay's word alone.
 * `reads` names each page read by the run it follows. */
function relayOf(runs: [name: string, status: Status][]) {
  const relay = {
    runs,
    reads: [] as string[],
    /** The HTTP status the relay gives a read of this page. */
    status: (_page: string) => 200,
    /** Resolves when a read of this page may answer. */
    holds: (_page: string): Promise<void> | void => {},
  };
  return Object.assign(relay, {
    capability: createWorkflows({
      reader: undefined,
      viewer: fixtureViewer,
      outbox: undefined,
      local: undefined,
      canAccess: () => true,
      host: workflowHost(async (_route, body) => {
        const cursor = (body as { cursor?: { beforeId: string } }).cursor;
        const name = cursor ? cursor.beforeId.slice(-1) : NEWEST;
        if (relay.reads.length > 99) throw new Error("Runaway reads");
        relay.reads.push(name);
        // What the relay holds when the read arrives is what a held read answers.
        const status = relay.status(name);
        const runs = relay.runs;
        await relay.holds(name);
        if (status !== 200)
          return Response.json(
            {
              error:
                status === 403
                  ? "not a channel member"
                  : status === 404
                    ? "workflow not found"
                    : "unavailable",
            },
            { status },
          );
        const start = cursor ? runs.findIndex(([run]) => run === name) + 1 : 0;
        const rows = runs.slice(start, start + 2);
        const last = rows.at(-1);
        return Response.json({
          runs: rows.map(([run, state]) => ({
            id: runId(run),
            workflow_id: fixtureDefinition.id,
            status: state,
            current_step: 1,
            execution_trace: [{ secret: `trace of ${run}` }],
            created_at: fixtureRun.createdAt,
            started_at: fixtureRun.startedAt,
            completed_at: state === "completed" ? fixtureRun.completedAt : null,
            error_code: null,
            error_message: null,
          })),
          next:
            last && runs.length > start + 2
              ? {
                  before: "2026-09-12T12:00:00.123456Z",
                  before_id: runId(last[0]),
                }
              : null,
        });
      }),
    }).capability,
  });
}
const show = (relay: ReturnType<typeof relayOf>) =>
  render(
    <WorkflowRuns capability={relay.capability} workflow={fixtureDefinition} />,
  );
const rows = () =>
  screen
    .queryAllByRole("article")
    .map(
      (row) =>
        `${row.querySelector("strong")?.textContent} ${row.querySelector(".workflow-key")?.textContent?.slice(-1)}`,
    );
const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
/** No run, no trace, exactly this line, and the one way back. */
function expectPurged(container: HTMLElement, line: string = NO_ACCESS) {
  expect(rows()).toEqual([]);
  expect(container).not.toHaveTextContent("trace of");
  expect(screen.getByRole("alert").textContent).toBe(line);
  expect(screen.queryByText("No runs yet.")).toBeNull();
  expect(screen.getByRole("button", { name: "Refresh runs" })).toBeEnabled();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it.each(REFUSALS)(
  "removes the runs and an open trace when the relay answers %i for the newest page, and reads again only on request",
  async (refusal, line) => {
    const relay = relayOf([
      ["b", "completed"],
      ["a", "completed"],
    ]);
    const { container } = show(relay);
    await advance(0);
    expect(rows()).toEqual(["Completed b", "Completed a"]);
    const details = container.querySelector("details") as HTMLDetailsElement;
    details.open = true;
    expect(details).toHaveTextContent("trace of b");

    relay.status = () => refusal;
    await advance(RUNS_SETTLED_POLL_MS);
    expect(relay.reads).toEqual([NEWEST, NEWEST]);
    expectPurged(container, line);

    // A workflow the relay refuses is not asked about again unasked.
    await advance(10 * RUNS_SETTLED_POLL_MS);
    expect(relay.reads).toHaveLength(2);

    // Still refused: the same line, and still no polling.
    fireEvent.click(screen.getByRole("button", { name: "Refresh runs" }));
    await advance(0);
    expect(relay.reads).toHaveLength(3);
    expectPurged(container, line);
    await advance(10 * RUNS_SETTLED_POLL_MS);
    expect(relay.reads).toHaveLength(3);

    relay.status = () => 200;
    const refresh = screen.getByRole("button", { name: "Refresh runs" });
    refresh.focus();
    fireEvent.click(refresh);
    await advance(0);
    expect(rows()).toEqual(["Completed b", "Completed a"]);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(refresh).not.toBeInTheDocument();
    // The control's focus goes to the list rather than to the document.
    expect(screen.getByRole("region", { name: "Workflow runs" })).toHaveFocus();
    // Polling is back.
    const read = relay.reads.length;
    await advance(RUNS_SETTLED_POLL_MS);
    expect(relay.reads).toHaveLength(read + 1);
  },
);

it.each(REFUSALS)(
  "removes every run when the relay answers %i for an older page",
  async (refusal, line) => {
    const relay = relayOf([
      ["c", "completed"],
      ["b", "completed"],
      ["a", "completed"],
    ]);
    const { container } = show(relay);
    await advance(0);
    relay.status = (page: string) => (page === "b" ? refusal : 200);
    fireEvent.click(screen.getByRole("button", { name: "Load older runs" }));
    await advance(0);
    expect(relay.reads).toEqual([NEWEST, "b"]);
    expectPurged(container, line);
    expect(
      screen.queryByRole("button", { name: "Load older runs" }),
    ).toBeNull();
    await advance(10 * RUNS_SETTLED_POLL_MS);
    expect(relay.reads).toHaveLength(2);
  },
);

it.each(REFUSALS)(
  "removes every run when the relay answers %i for the reread of a page with an active run",
  async (refusal, line) => {
    const relay = relayOf([
      ["d", "completed"],
      ["c", "completed"],
      ["b", "running"],
      ["a", "completed"],
    ]);
    const { container } = show(relay);
    await advance(0);
    fireEvent.click(screen.getByRole("button", { name: "Load older runs" }));
    await advance(0);
    expect(rows()).toHaveLength(4);
    (container.querySelectorAll("details")[2] as HTMLDetailsElement).open =
      true;

    // The newest page still reads; only the page holding the active run does not.
    relay.status = (page: string) => (page === "c" ? refusal : 200);
    await advance(RUNS_ACTIVE_POLL_MS);
    expect(relay.reads).toEqual([NEWEST, "c", NEWEST, "c"]);
    expectPurged(container, line);
    await advance(10 * RUNS_SETTLED_POLL_MS);
    expect(relay.reads).toHaveLength(4);
  },
);

it.each([429, 503])(
  "keeps the runs shown when a read fails with %i",
  async (status) => {
    const relay = relayOf([
      ["d", "completed"],
      ["c", "completed"],
      ["b", "running"],
      ["a", "completed"],
    ]);
    const { container } = show(relay);
    await advance(0);
    fireEvent.click(screen.getByRole("button", { name: "Load older runs" }));
    await advance(0);
    relay.status = () => status;
    await advance(RUNS_ACTIVE_POLL_MS);
    expect(relay.reads).toEqual([NEWEST, "c", NEWEST, "c"]);
    expect(rows()).toHaveLength(4);
    expect(container).toHaveTextContent("trace of b");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Couldn't read workflow data. Try again.",
    );
    // The failed newest page already says so for the whole list.
    expect(screen.queryByText(OUT_OF_DATE)).toBeNull();
  },
);

it("says older statuses may be out of date while the reread of a page with an active run fails, until one succeeds", async () => {
  const relay = relayOf([
    ["d", "completed"],
    ["c", "completed"],
    ["b", "running"],
    ["a", "completed"],
  ]);
  show(relay);
  await advance(0);
  fireEvent.click(screen.getByRole("button", { name: "Load older runs" }));
  await advance(0);
  expect(screen.queryByText(OUT_OF_DATE)).toBeNull();

  // The run finishes, but only the newest page can be read.
  relay.runs = [
    ["d", "completed"],
    ["c", "completed"],
    ["b", "completed"],
    ["a", "completed"],
  ];
  relay.status = (page: string) => (page === "c" ? 503 : 200);
  await advance(RUNS_ACTIVE_POLL_MS);
  expect(relay.reads).toEqual([NEWEST, "c", NEWEST, "c"]);
  // The rows stay, and nothing else about the list has failed.
  expect(rows()).toEqual([
    "Completed d",
    "Completed c",
    "Running b",
    "Completed a",
  ]);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("button", { name: "Refresh runs" })).toBeNull();
  const notice = screen.getByText(OUT_OF_DATE);
  expect(notice).toHaveRole("status");

  // A second failure leaves the same line in place, so it is not said again.
  await advance(RUNS_ACTIVE_POLL_MS);
  expect(relay.reads).toEqual([NEWEST, "c", NEWEST, "c", NEWEST, "c"]);
  expect(rows()[2]).toBe("Running b");
  expect(screen.getByText(OUT_OF_DATE)).toBe(notice);

  relay.status = () => 200;
  await advance(RUNS_ACTIVE_POLL_MS);
  expect(rows()[2]).toBe("Completed b");
  expect(screen.queryByText(OUT_OF_DATE)).toBeNull();
});

it("says nothing about an older page that holds only finished runs, which is never reread", async () => {
  const relay = relayOf([
    ["d", "running"],
    ["c", "completed"],
    ["b", "completed"],
    ["a", "completed"],
  ]);
  show(relay);
  await advance(0);
  fireEvent.click(screen.getByRole("button", { name: "Load older runs" }));
  await advance(0);
  relay.status = (page: string) => (page === "c" ? 503 : 200);
  await advance(RUNS_ACTIVE_POLL_MS);
  await advance(RUNS_ACTIVE_POLL_MS);
  expect(relay.reads).toEqual([NEWEST, "c", NEWEST, NEWEST]);
  expect(rows()).toHaveLength(4);
  expect(screen.queryByText(OUT_OF_DATE)).toBeNull();
});

it.each([200, 503])(
  "stays empty when a read that was under way answers %i after the refusal",
  async (late) => {
    const relay = relayOf([
      ["d", "completed"],
      ["c", "completed"],
      ["b", "running"],
      ["a", "completed"],
    ]);
    const { container } = show(relay);
    await advance(0);
    fireEvent.click(screen.getByRole("button", { name: "Load older runs" }));
    await advance(0);

    // One poll reads both pages. The older one is refused at once while the
    // newest, which the relay answers otherwise, is still on its way.
    let release = () => {};
    relay.status = (page: string) => (page === "c" ? 403 : late);
    relay.holds = (page: string) =>
      page === NEWEST
        ? new Promise<void>((resolve) => {
            release = resolve;
          })
        : undefined;
    await advance(RUNS_ACTIVE_POLL_MS);
    expect(relay.reads).toEqual([NEWEST, "c", NEWEST, "c"]);
    expectPurged(container);

    release();
    await advance(0);
    expectPurged(container);
    await advance(10 * RUNS_SETTLED_POLL_MS);
    expect(relay.reads).toHaveLength(4);
  },
);

it("stays empty when the reread of an older page answers after the newest page was refused", async () => {
  const relay = relayOf([
    ["d", "completed"],
    ["c", "completed"],
    ["b", "running"],
    ["a", "completed"],
  ]);
  const { container } = show(relay);
  await advance(0);
  fireEvent.click(screen.getByRole("button", { name: "Load older runs" }));
  await advance(0);

  let release = () => {};
  relay.status = (page: string) => (page === NEWEST ? 403 : 200);
  relay.holds = (page: string) =>
    page === "c"
      ? new Promise<void>((resolve) => {
          release = resolve;
        })
      : undefined;
  await advance(RUNS_ACTIVE_POLL_MS);
  expectPurged(container);

  release();
  await advance(0);
  expectPurged(container);
});

it("does not take a read begun before the refusal as the answer to Refresh runs", async () => {
  const relay = relayOf([
    ["d", "completed"],
    ["c", "completed"],
    ["b", "running"],
    ["a", "completed"],
  ]);
  const { container } = show(relay);
  await advance(0);
  fireEvent.click(screen.getByRole("button", { name: "Load older runs" }));
  await advance(0);
  let release = () => {};
  relay.status = (page: string) => (page === "c" ? 403 : 200);
  relay.holds = (page: string) =>
    page === NEWEST
      ? new Promise<void>((resolve) => {
          release = resolve;
        })
      : undefined;
  await advance(RUNS_ACTIVE_POLL_MS);
  expectPurged(container);

  // The newest page is still being read when the person asks again.
  relay.holds = () => {};
  fireEvent.click(screen.getByRole("button", { name: "Refresh runs" }));
  await advance(0);
  expect(relay.reads).toHaveLength(4);
  expect(rows()).toEqual([]);
  release();
  await advance(0);
  // That read's answer is dropped and the page is read afresh.
  expect(relay.reads).toEqual([NEWEST, "c", NEWEST, "c", NEWEST]);
  expect(rows()).toEqual(["Completed d", "Completed c"]);
  expect(screen.queryByRole("alert")).toBeNull();
});

it.each(REFUSALS)(
  "keeps the runs Refresh runs brought back when an older page asked for before it answers %i",
  async (refusal, line) => {
    const relay = relayOf([
      ["c", "completed"],
      ["b", "completed"],
      ["a", "completed"],
    ]);
    const { container } = show(relay);
    await advance(0);

    // The older page's refusal is on its way when the newest page is refused.
    let release = () => {};
    relay.status = () => refusal;
    relay.holds = (page: string) =>
      page === "b"
        ? new Promise<void>((resolve) => {
            release = resolve;
          })
        : undefined;
    fireEvent.click(screen.getByRole("button", { name: "Load older runs" }));
    await advance(RUNS_SETTLED_POLL_MS);
    expect(relay.reads).toEqual([NEWEST, "b", NEWEST]);
    expectPurged(container, line);

    relay.status = () => 200;
    relay.holds = () => {};
    fireEvent.click(screen.getByRole("button", { name: "Refresh runs" }));
    await advance(0);
    expect(rows()).toEqual(["Completed c", "Completed b"]);

    // The answer to a read from before the person asked again changes nothing.
    release();
    await advance(0);
    expect(rows()).toEqual(["Completed c", "Completed b"]);
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Load older runs" }));
    await advance(0);
    expect(rows()).toEqual(["Completed c", "Completed b", "Completed a"]);
  },
);

it.each([403, 404, 200])(
  "keeps the runs Refresh runs brought back when the reread of an active page asked for before it answers %i",
  async (late) => {
    const relay = relayOf([
      ["d", "completed"],
      ["c", "completed"],
      ["b", "running"],
      ["a", "completed"],
    ]);
    const { container } = show(relay);
    await advance(0);
    fireEvent.click(screen.getByRole("button", { name: "Load older runs" }));
    await advance(0);

    // One poll reads both pages. The newest is refused at once while the page
    // holding the running run is still on its way.
    let release = () => {};
    const refusal = late === 200 ? 403 : late;
    relay.status = (page: string) => (page === NEWEST ? refusal : late);
    relay.holds = (page: string) =>
      page === "c"
        ? new Promise<void>((resolve) => {
            release = resolve;
          })
        : undefined;
    await advance(RUNS_ACTIVE_POLL_MS);
    expect(relay.reads).toEqual([NEWEST, "c", NEWEST, "c"]);
    expectPurged(container, late === 404 ? UNAVAILABLE : NO_ACCESS);

    // The run has finished by the time the person asks again.
    relay.runs = [
      ["d", "completed"],
      ["c", "completed"],
      ["b", "completed"],
      ["a", "completed"],
    ];
    relay.status = () => 200;
    relay.holds = () => {};
    fireEvent.click(screen.getByRole("button", { name: "Refresh runs" }));
    await advance(0);
    fireEvent.click(screen.getByRole("button", { name: "Load older runs" }));
    await advance(0);
    const recovered = [
      "Completed d",
      "Completed c",
      "Completed b",
      "Completed a",
    ];
    expect(rows()).toEqual(recovered);
    // The list does not wait for that read before it polls again.
    const read = relay.reads.length;
    await advance(RUNS_SETTLED_POLL_MS);
    expect(relay.reads).toHaveLength(read + 1);

    // Neither a refusal nor the run's old status comes back with it.
    release();
    await advance(0);
    expect(rows()).toEqual(recovered);
    expect(screen.queryByRole("alert")).toBeNull();
  },
);
