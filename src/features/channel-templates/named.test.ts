// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import type { LocalAgents } from "../agents/local";
import type { RelaySession } from "../relay/session";
import { channelTemplates, TEMPLATES_KEY } from "./local";
import { projectTemplateId } from "../solo/workspace";
import { namedSetup } from "./named";

const own = "a".repeat(64);
const member = "b".repeat(64);
const archived = "c".repeat(64);

function fixture(
  sections = [{ id: "s1", name: "Review" }],
  ready = true,
  store: { writable?: boolean; cached?: boolean; entries?: unknown[] } = {},
) {
  const session = {
    sidebarPreferences: {
      writable: store.writable ?? true,
      refresh: vi.fn(async () => {}),
      snapshot: () =>
        ready
          ? {
              status: "ready",
              cached: store.cached ?? false,
              data: { sections, assignments: {} },
            }
          : { status: "error", error: "offline" },
    },
    channelKit: {
      refresh: vi.fn(async () => {}),
      snapshot: () => ({ status: "ready", entries: store.entries ?? [] }),
    },
    agentChoices: {
      refresh: vi.fn(async () => {}),
      snapshot: () => ({
        templates: {
          status: "ready",
          complete: true,
          identities: [own, member].map((pubkey) => ({
            pubkey,
            name: "A",
            managed: true,
          })),
        },
        identities: [],
        archives: { status: "ready", archived: [] },
      }),
    },
    channels: { list: () => ({ status: "ready", channels: [] }) },
  } as unknown as RelaySession;
  const teams: {
    status: string;
    list: { id: string; members: string[] }[] | undefined;
  } = { status: "ready", list: [{ id: "t1", members: [member, archived] }] };
  const local = {
    snapshot: () => ({ status: teams.status, agents: [], teams: teams.list }),
  } as unknown as LocalAgents;
  return { session, local, teams };
}

afterEach(() => localStorage.removeItem(TEMPLATES_KEY));

it("applies a template by name, with its teams' available members, in the named section", async () => {
  const { id } = channelTemplates.save({
    name: "Buzz Team",
    teams: ["t1"],
    agents: [own],
    canvas: "Hi",
  });
  const { session, local } = fixture();
  expect(
    await namedSetup(session, local, {
      section: "review",
      template: " buzz team ",
    }),
  ).toEqual({
    groupId: "s1",
    templateId: id,
    canvas: "Hi",
    agents: [own, member],
  });
  expect(await namedSetup(session, local, { template: id })).toMatchObject({
    groupId: "",
    templateId: id,
  });
});

it("rejects a missing or ambiguous choice with a code, and a failed read without one", async () => {
  channelTemplates.save({ name: "Dup", teams: [], agents: [], canvas: "" });
  channelTemplates.save({ name: "dup", teams: [], agents: [], canvas: "" });
  const { session, local } = fixture([
    { id: "s1", name: "Review" },
    { id: "s2", name: "review" },
  ]);
  await expect(
    namedSetup(session, local, { template: "Gone" }),
  ).rejects.toMatchObject({ code: "template_not_found" });
  await expect(
    namedSetup(session, local, { template: "dup" }),
  ).rejects.toMatchObject({ code: "template_ambiguous" });
  await expect(
    namedSetup(session, local, { section: "Review" }),
  ).rejects.toMatchObject({ code: "section_ambiguous" });
  await expect(
    namedSetup(session, local, { section: "Other" }),
  ).rejects.toMatchObject({ code: "section_not_found" });
  const offline = fixture(undefined, false);
  const failed = await namedSetup(offline.session, offline.local, {
    section: "Review",
  }).catch((e: unknown) => e);
  expect(failed).toBeInstanceOf(Error);
  expect((failed as { code?: string }).code).toBeUndefined();
});

it("files a section alone with its default template, reading the sidebar once", async () => {
  const id = await projectTemplateId("s1");
  const entries = [
    {
      record: {
        value: { type: "template", id, canvas: "", agents: [own], teamIds: [] },
      },
    },
  ];
  const { session, local } = fixture(undefined, true, { entries });
  expect(await namedSetup(session, local, { section: "Review" })).toEqual({
    groupId: "s1",
    templateId: id,
    canvas: "",
    agents: [own],
  });
  expect(session.sidebarPreferences.refresh).toHaveBeenCalledOnce();
});

it.each([
  { writable: false },
  { cached: true },
  { writable: false, template: "Daily" },
  { cached: true, template: "Daily" },
])(
  "holds a section read that isn't live, with no code: %o",
  async ({ template, ...store }) => {
    channelTemplates.save({ name: "Daily", teams: [], agents: [], canvas: "" });
    const { session, local } = fixture(undefined, true, store);
    const failed = await namedSetup(session, local, {
      section: "s1",
      ...(template ? { template } : {}),
    }).catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(Error);
    expect((failed as { code?: string }).code).toBeUndefined();
  },
);

it("resolves a template's teams on a host without native agents", async () => {
  channelTemplates.save({
    name: "Team",
    teams: ["t1"],
    agents: [],
    canvas: "",
  });
  const { session, local, teams } = fixture();
  teams.status = "unavailable";
  expect(await namedSetup(session, local, { template: "Team" })).toMatchObject({
    agents: [member],
  });
});

it("holds the channel with no code when teams haven't loaded, instead of dropping them", async () => {
  channelTemplates.save({
    name: "Team",
    teams: ["t1"],
    agents: [],
    canvas: "",
  });
  const { session, local, teams } = fixture();
  const list = teams.list;
  teams.list = undefined;
  for (const agents of [local, undefined]) {
    const failed = await namedSetup(session, agents, {
      template: "Team",
    }).catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(Error);
    expect((failed as { code?: string }).code).toBeUndefined();
  }
  // Teams that arrive later are read by the next attempt.
  teams.list = list;
  expect(await namedSetup(session, local, { template: "Team" })).toMatchObject({
    agents: [member],
  });
});
