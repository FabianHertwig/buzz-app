import { describe, expect, it, vi } from "vitest";
import {
  interestSlug,
  validateObject,
  watchSlug,
  type AttentionObject,
  type AttentionValue,
} from "./attention";
import { autoFixInterestId, createGithubPrAutoFix } from "./github-pr-auto-fix";
import type { Agent, AgentChange, AgentsSnapshot } from "./types";

const URL = "https://github.com/example/project/pull/1";
const CHANNEL = "0b0e5f4e-2a6c-4d8e-9f10-1a2b3c4d5e6f";
const OTHER = "6f1e0c0e-3b0a-4d7e-9a43-0b3c1d2e4f50";
// The first 40 hex digits of the URL's SHA-256, as `shasum -a 256` gives them.
const WATCH = "github-b8e7c1b09a4e54475f94b267aad113b64033d3c6";
const OURS = autoFixInterestId(WATCH);
const INPUT = { url: URL, label: "project#1", channel: CHANNEL };

type Objects = Record<string, AttentionValue>;
const objects = (values: Objects) =>
  Object.fromEntries(
    Object.entries(values).map(([slug, value]) => [
      slug,
      { slug, value, modifiedAt: 1 } satisfies AttentionObject,
    ]),
  );

function agent(name: string, attention: Objects = {}, extra: object = {}) {
  const pubkey = name.padEnd(64, "0");
  return {
    key: pubkey,
    pubkey,
    name,
    type: "example/agent",
    owner: "f".repeat(64),
    relay: "wss://relay.example.org",
    place: "here",
    attention: objects(attention),
    skipped: {},
    timers: {},
    attentionEnabled: true,
    config: undefined,
    ...extra,
  } as Agent;
}

const source = (interest: string, extra: object = {}) =>
  ({
    type: "source",
    interest_id: interest,
    enabled: true,
    provider: "attention/github-pr",
    config: { pr: URL },
    channel: CHANNEL,
    ...extra,
  }) as AttentionValue;
const interest = (extra: object = {}) =>
  ({ type: "interest", instructions: "Watch it.", ...extra }) as AttentionValue;
const timer = (id: string) =>
  ({
    type: "timer",
    interest_id: id,
    prompt: "Check it.",
    enabled: true,
    armed_at: 1,
    max_occurrences: null,
    expires_at: null,
    interval_secs: 86400,
  }) as unknown as AttentionValue;
/** An agent auto-fixing the pull request in CHANNEL. */
const fixing = (name: string, extra: object = {}) =>
  agent(name, {
    [interestSlug(OURS)]: interest(),
    [watchSlug(WATCH)]: source(OURS, extra),
  });

/** The agents service as auto-fix sees it: a save applies the change, and
 * fails, as the service does, when an expected object changed. */
function host(
  start: Agent[],
  {
    status = "ready" as AgentsSnapshot["status"],
    providers = ["attention/github-pr"],
  } = {},
) {
  let agents = start;
  const save = vi.fn(async (key: string, change: AgentChange) => {
    const found = agents.find((each) => each.key === key);
    if (!found) throw new Error("No such agent");
    for (const [slug, expected] of Object.entries(
      change.attentionExpected ?? {},
    ))
      if (JSON.stringify(found.attention[slug]) !== JSON.stringify(expected))
        throw new Error("Attention changed. Review it and try again.");
    const next = { ...found.attention };
    for (const [slug, value] of Object.entries(change.attention ?? {}))
      if (value === null) delete next[slug];
      else next[slug] = { slug, value, modifiedAt: 2 };
    agents = agents.map((each) =>
      each.key === key ? ({ ...each, attention: next } as Agent) : each,
    );
  });
  const autoFix = createGithubPrAutoFix({
    snapshot: () => ({ status, agents }),
    save,
    attentionProviders: () => providers.map((provider) => ({ provider })),
  });
  const now = (name: string) => {
    const found = agents.find((each) => each.name === name);
    if (!found) throw new Error(`No agent ${name}`);
    return found;
  };
  return { autoFix, save, now };
}

describe("watchId", () => {
  it("names the watch as github_watch_pr does, from any casing or suffix of the URL", async () => {
    const { autoFix } = host([]);
    expect(await autoFix.watchId(URL)).toBe(WATCH);
    expect(
      await autoFix.watchId("https://github.com/Example/Project/pull/1/files"),
    ).toBe(WATCH);
    await expect(
      autoFix.watchId("https://example.org/project/pull/1"),
    ).rejects.toThrow("Auto-fix needs a GitHub pull request URL.");
  });

  it("is available only while the GitHub pull request source runs", () => {
    expect(host([]).autoFix.available()).toBe(true);
    expect(host([], { providers: [] }).autoFix.available()).toBe(false);
  });
});

describe("enable and disable", () => {
  it("saves an Interest and a watch that wakes the conversation, then removes both", async () => {
    const { autoFix, save, now } = host([agent("loki")]);
    await autoFix.enable(now("loki"), INPUT);
    const on = save.mock.calls[0]?.[1] ?? {};
    expect(on.attention?.[watchSlug(WATCH)]).toMatchObject({
      type: "source",
      interest_id: OURS,
      enabled: true,
      provider: "attention/github-pr",
      config: { pr: URL, revision: expect.any(String) },
      channel: CHANNEL,
    });
    expect(on.attention?.[interestSlug(OURS)]).toMatchObject({
      type: "interest",
      title: "Auto-fix project#1",
      instructions: expect.stringContaining(URL),
    });
    // The agent's attention store accepts both as written.
    for (const [slug, value] of Object.entries(on.attention ?? {}))
      expect(validateObject(slug, value)).toBeUndefined();
    expect(
      autoFix.agents({ watchId: WATCH, channel: CHANNEL, members: [] }).active
        ?.name,
    ).toBe("loki");
    await autoFix.disable(now("loki"), URL);
    expect(now("loki").attention).toEqual({});
  });

  it("fails instead of replacing a watch or Interest made since the caller read the agent", async () => {
    const seen = agent("loki");
    const { autoFix } = host([fixing("loki", { channel: OTHER })]);
    await expect(autoFix.enable(seen, INPUT)).rejects.toThrow(
      "Attention changed",
    );
  });

  it("moves the agent's watch for another job, keeping that job's Interest", async () => {
    const { autoFix, now } = host([
      agent("loki", {
        "interest/reviews": interest(),
        [watchSlug(WATCH)]: source("reviews"),
      }),
    ]);
    const picked = autoFix.agents({
      watchId: WATCH,
      channel: CHANNEL,
      members: [now("loki").pubkey],
    });
    expect(picked.other?.name).toBe("loki");
    await autoFix.enable(picked.chosen ?? now("loki"), INPUT);
    expect(now("loki").attention[watchSlug(WATCH)]?.value).toMatchObject({
      interest_id: OURS,
    });
    expect(now("loki").attention["interest/reviews"]).toBeDefined();
  });

  it("keeps an Interest the owner edited, or another watch or timer uses", async () => {
    const edited = interest({ instructions: "Only fix lint." });
    const { autoFix, save, now } = host([
      agent("loki", {
        [interestSlug(OURS)]: edited,
        [watchSlug(WATCH)]: source(OURS),
        "timer/nightly": timer(OURS),
      }),
    ]);
    await autoFix.disable(now("loki"), URL);
    expect(save.mock.calls[0]?.[1].attention).toEqual({
      [watchSlug(WATCH)]: null,
    });
    await autoFix.enable(now("loki"), INPUT);
    expect(Object.keys(save.mock.calls[1]?.[1].attention ?? {})).toEqual([
      watchSlug(WATCH),
    ]);
    expect(now("loki").attention[interestSlug(OURS)]?.value).toEqual(edited);
  });

  it("keeps the Interest while a watch the host skipped uses it", async () => {
    const loki = {
      ...fixing("loki"),
      skipped: {
        "watch/broken": {
          slug: "watch/broken",
          value: source(OURS, { config: {} }),
          modifiedAt: 1,
          problem: "Invalid",
        },
      },
    } as Agent;
    const { autoFix, save } = host([loki]);
    await autoFix.disable(loki, URL);
    expect(save.mock.calls[0]?.[1].attention).toEqual({
      [watchSlug(WATCH)]: null,
    });
  });

  it("saves nothing to turn off an agent without the watch", async () => {
    const { autoFix, save, now } = host([agent("loki")]);
    await autoFix.disable(now("loki"), URL);
    expect(save).not.toHaveBeenCalled();
  });
});

describe("enable refuses", () => {
  it("while the Interest is paused, Attention is off, or another agent auto-fixes it", async () => {
    const paused = agent("paused", {
      [interestSlug(OURS)]: interest({ paused: true }),
    });
    const off = agent("off", {}, { attentionEnabled: false });
    let found = host([paused, off]);
    expect(found.autoFix.paused(paused, WATCH)).toBe(true);
    await expect(found.autoFix.enable(paused, INPUT)).rejects.toThrow(
      "paused. Resume it",
    );
    await expect(found.autoFix.enable(off, INPUT)).rejects.toThrow(
      "Attention is off for off",
    );
    const odin = agent("odin");
    found = host([fixing("loki"), odin]);
    await expect(found.autoFix.enable(odin, INPUT)).rejects.toThrow(
      "loki is already auto-fixing project#1.",
    );
    expect(found.save).not.toHaveBeenCalled();
  });

  it("while any agent here is still loading its Attention, or the agent is gone", async () => {
    const odin = agent("odin");
    let found = host([odin, agent("loki", {}, { attentionPending: true })]);
    await expect(found.autoFix.enable(odin, INPUT)).rejects.toThrow(
      "loki’s Attention is still loading",
    );
    found = host([odin, agent("gone", {}, { place: "hosted" })]);
    await expect(
      found.autoFix.enable(agent("gone", {}, { place: "hosted" }), INPUT),
    ).rejects.toThrow("gone isn’t available here anymore.");
    await expect(
      host([odin], { status: "loading" }).autoFix.enable(odin, INPUT),
    ).rejects.toThrow("isn’t available here anymore");
  });

  it("a second turn-on for the conversation while the first is saving", async () => {
    const loki = agent("loki");
    const odin = agent("odin");
    const found = host([loki, odin]);
    let release = () => {};
    found.save.mockImplementationOnce(
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    const first = found.autoFix.enable(loki, INPUT);
    await vi.waitFor(() => expect(found.save).toHaveBeenCalled());
    await expect(found.autoFix.enable(odin, INPUT)).rejects.toThrow(
      "already turning on here",
    );
    release();
    await first;
    expect(found.save).toHaveBeenCalledTimes(1);
  });
});

describe("agents", () => {
  const pick = (
    agents: Agent[],
    members: readonly string[],
    extra: { remembered?: string; bestie?: string } = {},
  ) =>
    host(agents).autoFix.agents({
      watchId: WATCH,
      channel: CHANNEL,
      members,
      ...extra,
    });

  it("offers only agents that run here and are in the conversation", () => {
    const here = agent("here");
    const hosted = agent("hosted", {}, { place: "hosted" });
    const leaving = agent("leaving", {}, { deleting: true });
    const found = pick(
      [here, hosted, leaving, agent("outside")],
      [here.pubkey, hosted.pubkey, leaving.pubkey],
    );
    expect(found.candidates).toEqual([here]);
    expect(found.chosen).toBe(here);
  });

  it("shows an agent auto-fixing it here as on, after it left and ahead of other picks", () => {
    const loki = fixing("loki");
    const odin = agent("odin");
    expect(pick([loki, odin], [odin.pubkey])).toMatchObject({
      candidates: [odin],
      active: loki,
      chosen: loki,
    });
    expect(
      pick([odin, loki], [loki.pubkey, odin.pubkey], { remembered: odin.key })
        .chosen,
    ).toBe(loki);
  });

  it("doesn't count a watch that is off, ended, for another conversation or thread, or whose Interest is gone", () => {
    const ended = fixing("ended");
    const runs = {
      ...ended,
      sourceRuns: {
        [watchSlug(WATCH)]: JSON.stringify(ended.attention[watchSlug(WATCH)]),
      },
    } as Agent;
    for (const each of [
      fixing("off", { enabled: false }),
      runs,
      fixing("elsewhere", { channel: OTHER }),
      fixing("thread", { root: "e".repeat(64) }),
      agent("bare", { [watchSlug(WATCH)]: source(OURS) }),
    ])
      expect(pick([each], [each.pubkey]).active).toBeUndefined();
  });

  it("picks an agent watching it for another job, then the remembered pick, then the only agent", () => {
    const loki = fixing("loki", { channel: OTHER });
    const odin = agent("odin");
    const thor = agent("thor");
    expect(
      pick([odin, loki], [loki.pubkey, odin.pubkey], { remembered: odin.key }),
    ).toMatchObject({ other: loki, chosen: loki });
    expect(
      pick([odin, thor], [odin.pubkey, thor.pubkey], { remembered: thor.key })
        .chosen,
    ).toBe(thor);
    expect(
      pick([odin, thor], [odin.pubkey, thor.pubkey]).chosen,
    ).toBeUndefined();
  });

  it("offers the Bestie only when none of the owner's agents are in the conversation", () => {
    const loki = agent("loki");
    const odin = agent("odin");
    expect(pick([loki, odin], [], { bestie: odin.pubkey })).toMatchObject({
      candidates: [],
      chosen: undefined,
      bestie: odin,
    });
    expect(
      pick([loki, odin], [loki.pubkey], { bestie: odin.pubkey }).bestie,
    ).toBeUndefined();
  });
});
