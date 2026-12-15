import { afterEach, assert, expect, it, vi } from "vitest";
import { verifyEvent } from "nostr-tools";
import { createRelaySession, type RelaySession } from "../relay/session";
import {
  PublishRejected,
  type OutboxStorage,
  type OutgoingEvent,
} from "../relay/outbox";
import { matchesEvent } from "../relay/projection";
import { keypair, roster, signed } from "../relay/testing";
import type { RelayEvent } from "../relay/events";
import { acceptPublish } from "../relay/transport";
import {
  addChannelMember,
  addChannelMembersAtOnce,
  canAddMembers,
  canAddToDirectMessage,
  canShareSoloChat,
} from "./members";

const cleanups: (() => void)[] = [];
it.each([
  ["guest", "member", false],
  ["guest", "guest", false],
  ["member", "guest", true],
  ["owner", "guest", true],
  [undefined, "guest", false],
  [undefined, "member", true],
] as const)(
  "keeps invitation eligibility separate from the %s viewer's %s admission default",
  (viewerRole, joinRole, allowed) => {
    expect(
      canAddMembers(
        { viewer: "viewer", outbox: { supports: () => true } },
        {
          id: "channel",
          name: "Updates",
          channelType: "stream",
          joinRole,
          viewerRole,
          members: viewerRole ? ["viewer"] : [],
          ...(viewerRole === "guest" || !viewerRole
            ? { readOnly: true as const }
            : {}),
        },
      ),
    ).toBe(allowed);
  },
);
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.useRealTimers();
});
function setup(
  type = "stream",
  visibility: "private" | "public" = "private",
  joinRole: "member" | "guest" = "member",
) {
  const viewer = keypair(),
    relay = keypair(),
    person = keypair();
  const id = "11111111-1111-4111-8111-111111111111";
  let members = [viewer.pubkey];
  let personRole: string | undefined;
  let clock = 1700000000;
  let fail = "";
  let unknown = false;
  let loseReceipt = false;
  let apply = true;
  let foreign = false;
  let agent = false;
  let echo = false;
  let failRoster = false;
  let rolesAvailable = true;
  let failInvitationRead = false;
  let recordedInvitation: RelayEvent | undefined;
  let onInvitationRead: (() => void) | undefined;
  const invitationReads: import("../relay/events").ReadFilter[][] = [];
  let failSave = false;
  let failAcknowledgement = false;
  let onJournalRead: (() => void | Promise<void>) | undefined;
  let roleGate: { entered(): void; held: Promise<void> } | undefined;
  const published: RelayEvent[] = [];
  const publish = vi.fn(async (event: RelayEvent) => {
    if (fail) throw unknown ? new Error(fail) : new PublishRejected(fail);
    if (apply) {
      members = [...new Set([...members, person.pubkey])];
      personRole = event.tags.find(([tag]) => tag === "role")?.[1] ?? joinRole;
    }
    clock++;
    published.push(event);
    if (loseReceipt) throw new Error("Receipt lost after membership applied");
    return event;
  });
  let records: readonly OutgoingEvent[] = [];
  const create = () =>
    createRelaySession(
      {
        viewer: viewer.pubkey,
        relayAuthor: relay.pubkey,
        media: () => undefined,
        readAgentLibrary: async () => ({
          definitions: [],
          identities: agent ? [{ pubkey: person.pubkey, name: "Agent" }] : [],
        }),
        memberAdministration: {
          sign: async (template) => signed(viewer, template),
          publish: async (event) => {
            await publish(event);
          },
        },
        writer: {
          kinds: [9, 9000, 9007],
          sign: async (template) => signed(viewer, template),
          publish: async (event) => {
            await publish(event);
          },
        },
        query: async (filters) => {
          if (filters.some((filter) => filter.kinds?.includes(9000))) {
            invitationReads.push([...filters]);
            onInvitationRead?.();
            if (failInvitationRead)
              throw new Error("Invitation read unavailable");
            return recordedInvitation ? [recordedInvitation] : [];
          }
          if (
            roleGate &&
            filters.some((filter) => filter.kinds?.includes(39001))
          ) {
            const gate = roleGate;
            roleGate = undefined;
            gate.entered();
            await gate.held;
          }
          if (
            failRoster &&
            (published.length || recordedInvitation) &&
            filters.some((filter) => filter.kinds?.includes(39002))
          )
            throw new Error("Roster unavailable");
          return [
            ...(echo ? published : []),
            signed(relay, {
              kind: 39000,
              content: "",
              tags: [
                ["d", id],
                ["t", type === "solo" ? "stream" : type],
                ...(type === "solo" ? [["t", "buzz.solo"]] : []),
                [visibility],
                ["join_role", joinRole],
                ["name", "Design"],
              ],
            }),
            ...(rolesAvailable
              ? [
                  signed(relay, {
                    kind: 39001,
                    content: "",
                    created_at: clock,
                    tags: [
                      ["d", id],
                      ...(personRole === "admin" &&
                      members.includes(person.pubkey)
                        ? [["p", person.pubkey, "admin"]]
                        : []),
                    ],
                  }),
                ]
              : []),
            personRole
              ? signed(relay, {
                  kind: 39002,
                  content: "",
                  created_at: clock,
                  tags: [
                    ["d", id],
                    ...members.map((key) =>
                      key === person.pubkey && personRole
                        ? ["p", key, "", personRole]
                        : ["p", key],
                    ),
                  ],
                })
              : roster(foreign ? person : relay, id, members, clock),
          ].filter((event) =>
            filters.some((filter) => matchesEvent(event, filter)),
          );
        },
      },
      {
        outboxStorage: {
          load: (options) =>
            options?.readOnly && onJournalRead
              ? Promise.resolve(onJournalRead()).then(() =>
                  structuredClone(records),
                )
              : structuredClone(records),
          save: (next) => {
            if (
              failSave ||
              (failAcknowledgement && next.some((item) => item.acknowledged))
            )
              throw new Error("Storage unavailable");
            records = structuredClone(next);
          },
        },
      },
    );
  let owner = create();
  cleanups.push(() => owner.dispose());
  return {
    get session() {
      return owner.session;
    },
    dispose: () => owner.dispose(),
    records: () => records,
    onJournalRead(run: typeof onJournalRead) {
      onJournalRead = run;
    },
    guard: () => {
      records = records.map((item) => ({ ...item, guarded: true }));
    },
    legacy: () => {
      records = records.map(
        ({ recovery: _recovery, acknowledged: _acknowledged, ...item }) => item,
      );
    },
    setAcknowledgementFailure: (value: boolean) => {
      failAcknowledgement = value;
    },
    restart: () => {
      owner.dispose();
      owner = create();
    },
    id,
    person,
    viewer,
    publish,
    setLostReceipt: (value: boolean) => {
      loseReceipt = value;
    },
    profileAdd: (active = () => true) =>
      owner.session.channelWrites.addAgents(id, [person.pubkey], active),
    setSaveFailure: (value: boolean) => {
      failSave = value;
    },
    setEcho: () => {
      echo = true;
    },
    invitationReads,
    setInvitationReadFailure: (value: boolean) => {
      failInvitationRead = value;
    },
    recordOriginal: () => {
      recordedInvitation = records[0]?.signed;
    },
    onInvitationRead: (run: () => void) => {
      onInvitationRead = run;
    },
    holdRoleRead: () => {
      let release!: () => void;
      let entered!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      roleGate = { entered, held };
      return { release, started };
    },
    setRolesAvailable: (value: boolean) => {
      rolesAvailable = value;
    },
    setRosterFailure: (value: boolean) => {
      failRoster = value;
    },
    removePerson: () => {
      members = [viewer.pubkey];
      clock++;
    },
    confirmPerson: (role?: string) => {
      members = [viewer.pubkey, person.pubkey];
      personRole = role;
      clock++;
    },
    managedAdd: () => owner.session.memberAdditions.add(id, person.pubkey),
    setFail: (value: string, uncertain = false) => {
      fail = value;
      unknown = uncertain;
    },
    setApply: (value: boolean) => {
      apply = value;
    },
    setForeign: () => {
      foreign = true;
    },
    removeViewer: () => {
      members = [];
      clock++;
    },
    setAgent: async () => {
      agent = true;
      await owner.session.agentChoices.refresh();
    },
    async ready() {
      owner.session.channels.ensureList();
      await vi.waitFor(() =>
        expect(owner.session.channels.list().status).toBe("ready"),
      );
    },
    add: (signal = new AbortController().signal, intent = {}) =>
      addChannelMember(owner.session, id, person.pubkey, signal, intent),
  };
}
it("adds a private-channel participant explicitly and confirms the live roster using membership capability alone", async () => {
  const t = setup();
  await t.ready();
  await t.add();
  expect(t.publish).toHaveBeenCalledOnce();
  expect(t.publish.mock.calls[0]?.[0].tags).toEqual(
    expect.arrayContaining([
      ["h", t.id],
      ["p", t.person.pubkey],
    ]),
  );
  expect(t.publish.mock.calls[0]?.[0].tags).toContainEqual(["role", "member"]);
  expect(t.session.channels.list().channels[0]?.members).toContain(
    t.person.pubkey,
  );
  await t.add();
  expect(t.publish).toHaveBeenCalledOnce();
});
it("uses the bot role for an existing library agent", async () => {
  const t = setup();
  await t.ready();
  await t.setAgent();
  await t.add();
  expect(t.publish.mock.calls[0]?.[0].tags).toContainEqual(["role", "bot"]);
});
it("uses the guest role for an agent when the addition asks for it", async () => {
  const t = setup();
  await t.ready();
  await t.setAgent();
  await t.add(undefined, { role: "guest" });
  const tags = t.publish.mock.calls[0]?.[0].tags;
  expect(tags).toContainEqual(["role", "guest"]);
  expect(tags).not.toContainEqual(["role", "bot"]);
});
it("never retries a failed Bot addition for a guest add, in the session or after restart", async () => {
  const t = setup();
  await t.ready();
  await t.setAgent();
  const guest = () =>
    t.session.memberAdditions.add(t.id, t.person.pubkey, { role: "guest" });
  t.setFail("Not committed");
  await expect(t.managedAdd()).rejects.toThrow(/Not committed/);
  t.setFail("");
  const saved = t.records()[0];
  expect(saved?.event.tags).toContainEqual(["role", "bot"]);
  await expect(guest()).rejects.toThrow(/another role/);
  t.restart();
  await t.ready();
  await t.setAgent();
  await expect(guest()).rejects.toThrow(/another role/);
  // Only the first Bot attempt was ever sent, and its receipt is kept.
  expect(t.publish).toHaveBeenCalledOnce();
  expect(t.records()).toHaveLength(1);
  expect(t.records()[0]).toMatchObject({ event: { id: saved?.event.id } });
  expect(t.records()[0]?.acknowledged).toBeFalsy();
  expect(t.session.channels.list().channels[0]?.members).not.toContain(
    t.person.pubkey,
  );
  // Removing the Not sent item in Outbox clears the way for the guest add.
  const id = saved?.event.id;
  if (!id) throw new Error("Expected the Bot receipt");
  await t.session.outbox?.dismiss(id);
  await guest();
  expect(t.publish).toHaveBeenCalledTimes(2);
  const sent = t.publish.mock.calls[1]?.[0];
  expect(sent?.id).not.toBe(id);
  expect(sent?.tags).toContainEqual(["role", "guest"]);
  expect(sent?.tags).not.toContainEqual(["role", "bot"]);
});
it("doesn't join or race an addition still under way with another role", async () => {
  const t = setup();
  await t.ready();
  await t.setAgent();
  const first = t.managedAdd();
  await expect(
    t.session.memberAdditions.add(t.id, t.person.pubkey, { role: "guest" }),
  ).rejects.toThrow(/another role/);
  await first;
  expect(t.publish).toHaveBeenCalledOnce();
  expect(t.publish.mock.calls[0]?.[0].tags).toContainEqual(["role", "bot"]);
  expect(t.publish.mock.calls[0]?.[0].tags).not.toContainEqual([
    "role",
    "guest",
  ]);
});
it("adds a participant despite a private channel's saved Guest default", async () => {
  const t = setup("stream", "private", "guest");
  await t.ready();
  await t.managedAdd();
  expect(t.publish.mock.calls[0]?.[0].tags).toContainEqual(["role", "member"]);
});
it.each(["private", "public"] as const)(
  "keeps Solo invitations participatory with a %s chat's Guest visitor default",
  async (visibility) => {
    const t = setup("solo", visibility, "guest");
    await t.ready();
    await t.managedAdd();
    expect(t.publish).toHaveBeenCalledOnce();
    expect(t.publish.mock.calls[0]?.[0].tags).toContainEqual([
      "role",
      "member",
    ]);
    expect(t.session.channels.list().channels[0]?.members).toContain(
      t.person.pubkey,
    );
  },
);
it("keeps a saved Solo Guest invitation separate from participation across restart", async () => {
  const t = setup("solo", "public", "guest");
  await t.ready();
  const guest = () =>
    t.session.memberAdditions.add(t.id, t.person.pubkey, { role: "guest" });
  t.setFail("Not committed");
  await expect(guest()).rejects.toThrow(/Not committed/);
  const original = t.records()[0]?.event.id;
  expect(t.records()[0]?.event.tags).toContainEqual(["role", "guest"]);
  t.setFail("");
  await expect(t.managedAdd()).rejects.toThrow(/another role/);
  t.restart();
  await t.ready();
  await expect(t.managedAdd()).rejects.toThrow(/another role/);
  expect(t.publish).toHaveBeenCalledOnce();
  expect(t.records()).toHaveLength(1);
  expect(t.records()[0]).toMatchObject({ event: { id: original } });
  expect(t.records()[0]?.acknowledged).toBeFalsy();
  await guest();
  expect(t.publish).toHaveBeenCalledTimes(2);
  const retried = t.publish.mock.calls[1]?.[0];
  expect(retried?.id).toBe(original);
  expect(retried?.tags).toContainEqual(["role", "guest"]);
  expect(retried?.tags).not.toContainEqual(["role", "member"]);
});
it.each(["member", "guest"] as const)(
  "leaves the public %s admission default to the relay",
  async (joinRole) => {
    const t = setup("stream", "public", joinRole);
    await t.ready();
    await t.add();
    expect(
      t.publish.mock.calls[0]?.[0].tags.some(([tag]) => tag === "role"),
    ).toBe(false);
  },
);
it("does not resend an addition for someone already in the private channel", async () => {
  const t = setup("stream", "private", "guest");
  await t.ready();
  t.confirmPerson();
  await t.managedAdd();
  expect(t.publish).not.toHaveBeenCalled();
});
it("preserves a Guest assignment observed while a migration add waits for admission", async () => {
  const t = setup();
  await t.ready();
  const entered = gate();
  const release = gate();
  t.onJournalRead(() => {
    t.onJournalRead(() => {
      entered.resolve();
      return release.promise;
    });
  });
  const result = expect(
    t.session.memberAdditions.add(t.id, t.person.pubkey, {
      migration: "example-import",
    }),
  ).resolves.toBeUndefined();
  try {
    await entered.promise;
    t.confirmPerson("guest");
    await t.session.channelWrites.refreshMembership(t.id);
  } finally {
    release.resolve();
    await result;
  }
  expect(t.publish).not.toHaveBeenCalled();
  expect(t.records()).toEqual([]);
  await t.session.memberAdministration.refresh(t.id);
  expect(
    t.session.memberAdministration.snapshot(t.id).authority.roles[
      t.person.pubkey
    ],
  ).toBe("guest");
});
it.each(["guest", "admin"])(
  "does not replay a failed private addition over a newer %s admission after restart",
  async (role) => {
    const t = setup();
    await t.ready();
    t.setFail("Not committed");
    await expect(t.managedAdd()).rejects.toThrow(/Not committed/);
    const original = t.records()[0]?.event.id;
    t.confirmPerson(role);
    t.setFail("");
    t.restart();
    await t.ready();
    await t.managedAdd();
    expect(t.publish).toHaveBeenCalledOnce();
    expect(t.records()[0]).toMatchObject({
      event: { id: original },
      acknowledged: true,
    });
    expect(t.session.channels.list().channels[0]?.members).toContain(
      t.person.pubkey,
    );
  },
);
it("preserves a rejected operation and retries its exact identity", async () => {
  const t = setup();
  await t.ready();
  t.setFail("This agent only accepts additions from its owner");
  await expect(t.add()).rejects.toThrow(/only accepts/);
  const first = t.publish.mock.calls[0]?.[0].id;
  expect(t.session.channels.list().channels[0]?.members).not.toContain(
    t.person.pubkey,
  );
  t.setFail("");
  await t.add();
  expect(t.publish.mock.calls[1]?.[0].id).toBe(first);
});
it("does not claim an accepted write is confirmed membership", async () => {
  const t = setup();
  await t.ready();
  t.setApply(false);
  await expect(t.add()).rejects.toThrow(/not confirmed in the member list/);
});
it("rejects stale permission and foreign roster evidence before publishing", async () => {
  const t = setup();
  await t.ready();
  t.setForeign();
  await expect(t.add()).rejects.toThrow(/refresh channel membership/);
  expect(t.publish).not.toHaveBeenCalled();
  const revoked = setup();
  await revoked.ready();
  revoked.removeViewer();
  await expect(revoked.add()).rejects.toThrow();
  expect(revoked.publish).not.toHaveBeenCalled();
});
it.each(["dm", "unknown"])("never expands a %s conversation", async (type) => {
  const t = setup(type);
  await t.ready();
  expect(canAddMembers(t.session, t.session.channels.list().channels[0])).toBe(
    false,
  );
  await expect(t.add()).rejects.toThrow(/cannot add/);
  expect(t.publish).not.toHaveBeenCalled();
});
it("adds a member to a system channel through the session, which plugins use", async () => {
  const t = setup("system");
  await t.ready();
  expect(t.session.channels.list().channels).toEqual([]);
  await t.session.channels.resolve?.([t.id]);
  expect(t.session.channels.get?.(t.id)?.channelType).toBe("system");
  await t.managedAdd();
  expect(t.publish).toHaveBeenCalledOnce();
  expect(t.publish.mock.calls[0]?.[0].tags).toEqual(
    expect.arrayContaining([
      ["h", t.id],
      ["p", t.person.pubkey],
    ]),
  );
  expect(t.session.channels.get?.(t.id)?.members).toContain(t.person.pubkey);
  expect(t.session.channels.list().channels).toEqual([]);
});
it("cancellation before intent and session disposal never publish", async () => {
  const t = setup();
  await t.ready();
  const cancel = new AbortController();
  cancel.abort();
  await expect(t.add(cancel.signal)).rejects.toThrow();
  t.dispose();
  await expect(t.add()).rejects.toThrow();
  expect(t.publish).not.toHaveBeenCalled();
});

it.each([false, true])(
  "retains an echoed addition through roster recovery (read fails: %s)",
  async (readFails) => {
    const t = setup();
    await t.ready();
    t.setEcho();
    t.setApply(false);
    t.setRosterFailure(readFails);
    await expect(t.managedAdd()).rejects.toThrow();
    await vi.waitFor(() =>
      expect(t.session.outbox?.snapshot()[0]?.delivery).toBe("seen"),
    );
    t.setRosterFailure(false);
    await expect(t.managedAdd()).rejects.toThrow(
      /not confirmed in the member list/,
    );
    expect(t.publish).toHaveBeenCalledOnce();
    t.confirmPerson();
    await t.managedAdd();
    expect(t.publish).toHaveBeenCalledOnce();
  },
);
it.each(["rejected", "unknown", "unconfirmed"])(
  "supersedes a completed accepted addition only on explicit Add and recovers the new %s request",
  async (failure) => {
    const t = setup();
    await t.ready();
    await t.managedAdd();
    const first = t.publish.mock.calls[0]?.[0].id;
    expect(t.session.outbox?.snapshot()).toEqual([]);
    expect(t.session.memberAdditions.snapshot()).toEqual([]);
    t.removePerson();
    await t.session.channelWrites.refreshMembership(t.id);
    expect(t.publish).toHaveBeenCalledOnce();
    if (failure !== "unconfirmed")
      t.setFail("Failed re-add", failure === "unknown");
    else t.setApply(false);
    await expect(t.managedAdd()).rejects.toThrow();
    const second = t.publish.mock.calls[1]?.[0].id;
    expect(second).toBeDefined();
    expect(second).not.toBe(first);
    t.setFail("");
    t.setApply(true);
    if (failure === "unconfirmed") {
      await expect(t.managedAdd()).rejects.toThrow(
        /not confirmed in the member list/,
      );
      expect(t.publish).toHaveBeenCalledTimes(2);
      t.confirmPerson();
    }
    await t.managedAdd();
    const ids = t.publish.mock.calls.map(([event]) => event.id);
    expect(ids).toEqual(
      failure !== "unconfirmed" ? [first, second, second] : [first, second],
    );
  },
);

it.each([undefined, "example-import"])(
  "replaces an expired failed request on a new explicit addition (migration=%s)",
  async (migration) => {
    const t = setup();
    await t.ready();
    const add = () =>
      t.session.memberAdditions.add(t.id, t.person.pubkey, { migration });
    t.setFail("Rejected addition");
    await expect(add()).rejects.toThrow(/Rejected addition/);
    const first = t.publish.mock.calls[0]?.[0].id;
    if (!first) throw new Error("Expected invitation");
    t.setFail("");
    afterInvitationWindow(t);
    await add();
    expect(t.publish).toHaveBeenCalledTimes(2);
    const replacement = t.publish.mock.calls[1]?.[0];
    expect(replacement?.id).not.toBe(first);
    expect(replacement?.tags.filter(([tag]) => tag === "migration")).toEqual(
      migration === undefined ? [] : [["migration", migration]],
    );
    expect(t.records().find((item) => item.event.id === first)).toBeUndefined();
  },
);

it("doesn't replace an expired failed request on Retry", async () => {
  const t = setup();
  await t.ready();
  t.setFail("Rejected addition");
  await expect(t.managedAdd()).rejects.toThrow(/Rejected addition/);
  const first = t.publish.mock.calls[0]?.[0].id;
  t.setFail("");
  afterInvitationWindow(t);
  await expect(
    t.session.memberAdditions.add(t.id, t.person.pubkey, { retry: true }),
  ).rejects.toThrow(/addition expired/);
  expect(t.publish).toHaveBeenCalledOnce();
  expect(t.records()).toMatchObject([{ event: { id: first } }]);
});

it("keeps the exact failed request when durable dismissal fails", async () => {
  const t = setup();
  await t.ready();
  t.setFail("Rejected addition");
  await expect(t.managedAdd()).rejects.toThrow(/Rejected addition/);
  const first = t.publish.mock.calls[0]?.[0].id;
  if (!first) throw new Error("Expected invitation");
  t.setSaveFailure(true);
  await expect(t.session.outbox?.dismiss(first)).rejects.toThrow(
    /Storage unavailable/,
  );
  t.setSaveFailure(false);
  t.setFail("");
  await t.managedAdd();
  expect(t.publish.mock.calls.map(([event]) => event.id)).toEqual([
    first,
    first,
  ]);
});

it("does not mistake external retry and echo removal for dismissal of a failed addition", async () => {
  const t = setup();
  await t.ready();
  t.setFail("Rejected addition");
  await expect(t.managedAdd()).rejects.toThrow(/Rejected addition/);
  const first = t.publish.mock.calls[0]?.[0].id;
  if (!first) throw new Error("Expected invitation");
  t.setFail("");
  t.setApply(false);
  t.setEcho();
  t.session.outbox?.retry(first);
  await vi.waitFor(() =>
    expect(t.session.outbox?.snapshot()[0]?.delivery).toBe("seen"),
  );
  await expect(t.session.outbox?.dismiss(first)).rejects.toThrow(/Confirm/);
  await expect(t.managedAdd()).rejects.toThrow(
    /not confirmed in the member list/,
  );
  expect(t.publish.mock.calls.map(([event]) => event.id)).toEqual([
    first,
    first,
  ]);
});

it("does not reuse an older accepted request after dismissing a rejected re-add", async () => {
  const t = setup();
  await t.ready();
  await t.managedAdd();
  const first = t.publish.mock.calls[0]?.[0].id;
  t.removePerson();
  t.setFail("Rejected re-add");
  await expect(t.managedAdd()).rejects.toThrow(/Rejected re-add/);
  const second = t.publish.mock.calls[1]?.[0].id;
  if (!second) throw new Error("Expected re-add invitation");
  await t.session.outbox?.dismiss(second);
  t.setFail("");
  await t.managedAdd();
  const third = t.publish.mock.calls[2]?.[0].id;
  expect(third).toBeDefined();
  expect(third).not.toBe(first);
  expect(third).not.toBe(second);
});

it.each([false, true])(
  "re-adds after confirmed removal across session recreation (echo: %s)",
  async (echo) => {
    const t = setup();
    await t.ready();
    if (echo) t.setEcho();
    await t.managedAdd();
    const first = t.publish.mock.calls[0]?.[0].id;
    t.removePerson();
    t.restart();
    await t.ready();
    await t.managedAdd();
    expect(t.publish).toHaveBeenCalledTimes(2);
    expect(t.publish.mock.calls[1]?.[0].id).not.toBe(first);
  },
);
it("retains echoed unconfirmed intent across recreation until signed membership confirms it", async () => {
  const t = setup();
  await t.ready();
  t.setEcho();
  t.setApply(false);
  await expect(t.managedAdd()).rejects.toThrow(/not confirmed/);
  await vi.waitFor(() => expect(t.records()[0]?.delivery).toBe("seen"));
  t.restart();
  await t.ready();
  await expect(t.managedAdd()).rejects.toThrow(/not confirmed/);
  expect(t.publish).toHaveBeenCalledOnce();
  t.confirmPerson();
  await t.managedAdd();
  expect(t.records()[0]).toMatchObject({ acknowledged: true });
  t.removePerson();
  t.setApply(true);
  t.restart();
  await t.ready();
  await t.managedAdd();
  expect(t.publish).toHaveBeenCalledTimes(2);
});
it.each(["unknown", "accepted"])(
  "protects %s additions from dismissal and recovers the same ID after restart",
  async (delivery) => {
    const t = setup();
    await t.ready();
    t.setApply(false);
    if (delivery === "unknown") t.setFail("Receipt lost", true);
    await expect(t.managedAdd()).rejects.toThrow();
    const first = t.publish.mock.calls[0]?.[0].id;
    if (!first) throw new Error("Expected invitation");
    await expect(t.session.outbox?.dismiss(first)).rejects.toThrow(/Confirm/);
    await vi.waitFor(() => expect(t.records()[0]?.delivery).toBe(delivery));
    t.restart();
    await t.ready();
    await expect(t.session.outbox?.dismiss(first)).rejects.toThrow(/Confirm/);
    t.setFail("");
    t.setApply(true);
    await t.managedAdd();
    expect(t.publish.mock.calls.map(([event]) => event.id)).toEqual([
      first,
      first,
    ]);
  },
);

it.each([false, true])(
  "finishes restored uncertain delivery from roster proof without resending (legacy: %s)",
  async (legacy) => {
    const t = setup();
    await t.ready();
    t.setFail("Receipt lost", true);
    await expect(t.managedAdd()).rejects.toThrow();
    await vi.waitFor(() => expect(t.records()[0]?.delivery).toBe("unknown"));
    if (legacy) t.legacy();
    t.confirmPerson();
    t.restart();
    await t.ready();
    await t.managedAdd();
    expect(t.publish).toHaveBeenCalledOnce();
    expect(t.records()[0]).toMatchObject({
      delivery: "unknown",
      acknowledged: true,
    });
    t.removePerson();
    t.setFail("");
    t.restart();
    await t.ready();
    await t.managedAdd();
    expect(t.publish).toHaveBeenCalledTimes(2);
  },
);
it("protects a legacy echoed invitation until roster confirmation, including across restart", async () => {
  const t = setup();
  await t.ready();
  t.setEcho();
  t.setApply(false);
  await expect(t.managedAdd()).rejects.toThrow();
  await vi.waitFor(() => expect(t.records()[0]?.delivery).toBe("seen"));
  const first = t.records()[0]?.event.id;
  if (!first) throw new Error("Expected invitation");
  t.legacy();
  t.restart();
  await t.ready();
  await expect(t.managedAdd()).rejects.toThrow(/not confirmed/);
  await expect(t.session.outbox?.dismiss(first)).rejects.toThrow(/Confirm/);
  expect(t.publish).toHaveBeenCalledOnce();
  t.confirmPerson();
  await t.managedAdd();
  expect(t.records()[0]?.acknowledged).toBe(true);
  t.removePerson();
  t.setApply(true);
  t.restart();
  await t.ready();
  await t.managedAdd();
  expect(t.publish).toHaveBeenCalledTimes(2);
});
it("does not supersede an invitation when saving roster confirmation failed before restart", async () => {
  const t = setup();
  await t.ready();
  t.setEcho();
  t.setAcknowledgementFailure(true);
  await expect(t.managedAdd()).rejects.toThrow(/Storage unavailable/);
  await vi.waitFor(() => expect(t.records()[0]?.delivery).toBe("seen"));
  expect(t.records()[0]?.recovery).toBeDefined();
  expect(t.records()[0]?.acknowledged).toBeUndefined();
  t.removePerson();
  t.setAcknowledgementFailure(false);
  t.restart();
  await t.ready();
  await expect(t.managedAdd()).rejects.toThrow(/not confirmed/);
  expect(t.publish).toHaveBeenCalledOnce();
  t.confirmPerson();
  await t.managedAdd();
  expect(t.records()[0]?.acknowledged).toBe(true);
});
it("does not revive a completed receipt after failed re-add dismissal and restart", async () => {
  const t = setup();
  await t.ready();
  await t.managedAdd();
  t.removePerson();
  t.setFail("Rejected");
  await expect(t.managedAdd()).rejects.toThrow(/Rejected/);
  const second = t.publish.mock.calls[1]?.[0].id;
  if (!second) throw new Error("Expected invitation");
  await t.session.outbox?.dismiss(second);
  t.restart();
  await t.ready();
  t.setFail("");
  await t.managedAdd();
  expect(new Set(t.publish.mock.calls.map(([event]) => event.id)).size).toBe(3);
});

it("never replaces a legacy invitation after recovery adoption fails to save", async () => {
  const t = setup();
  await t.ready();
  t.setEcho();
  t.setApply(false);
  await expect(t.managedAdd()).rejects.toThrow();
  await vi.waitFor(() => expect(t.records()[0]?.delivery).toBe("seen"));
  t.legacy();
  t.restart();
  await t.ready();
  t.setSaveFailure(true);
  await expect(t.managedAdd()).rejects.toThrow(/Storage unavailable/);
  expect(t.publish).toHaveBeenCalledOnce();
  t.setSaveFailure(false);
  await expect(t.managedAdd()).rejects.toThrow(/not confirmed/);
  expect(t.publish).toHaveBeenCalledOnce();
  expect(t.records()[0]?.recovery).toBeDefined();
  t.confirmPerson();
  await t.managedAdd();
  expect(t.publish).toHaveBeenCalledOnce();
});

it("does not bypass profile eligibility when recovering a guarded invitation after restart", async () => {
  const t = setup();
  await t.ready();
  t.setFail("Receipt lost", true);
  await expect(t.managedAdd()).rejects.toThrow();
  await vi.waitFor(() => expect(t.records()[0]?.delivery).toBe("unknown"));
  const first = t.records()[0]?.event.id;
  t.guard();
  t.restart();
  await t.ready();
  t.setFail("");
  await expect(t.managedAdd()).rejects.toThrow(/agent’s profile/);
  expect(t.publish.mock.calls.map(([event]) => event.id)).toEqual([first]);
});

it.each([false, true])(
  "profile re-add skips a Members-acknowledged receipt (restart: %s)",
  async (restart) => {
    const t = setup();
    await t.ready();
    await t.setAgent();
    t.setLostReceipt(true);
    await expect(t.profileAdd()).rejects.toThrow(/Receipt lost/);
    const first = t.publish.mock.calls[0]?.[0].id;
    expect(t.session.outbox?.snapshot()[0]).toMatchObject({
      guarded: true,
      delivery: "unknown",
    });
    await t.managedAdd();
    expect(t.publish).toHaveBeenCalledOnce();
    expect(t.records()[0]).toMatchObject({
      acknowledged: true,
      delivery: "unknown",
    });
    t.removePerson();
    t.setLostReceipt(false);
    if (restart) {
      t.restart();
      await t.ready();
      await t.setAgent();
    }
    await expect(t.profileAdd(() => false)).rejects.toThrow(/cancelled/);
    expect(t.publish).toHaveBeenCalledOnce();
    await t.profileAdd();
    const second = t.publish.mock.calls[1]?.[0].id;
    expect(second).toBeDefined();
    expect(second).not.toBe(first);
    expect(t.session.channels.list().channels[0]?.members).toContain(
      t.person.pubkey,
    );
  },
);
it.each([false, true])(
  "profile retry preserves its unacknowledged invitation (restart: %s)",
  async (restart) => {
    const t = setup();
    await t.ready();
    await t.setAgent();
    t.setFail("Receipt lost", true);
    await expect(t.profileAdd()).rejects.toThrow(/Receipt lost/);
    const first = t.publish.mock.calls[0]?.[0].id;
    await vi.waitFor(() => expect(t.records()[0]?.delivery).toBe("unknown"));
    if (restart) {
      t.restart();
      await t.ready();
      await t.setAgent();
    }
    t.setFail("");
    await t.profileAdd();
    expect(t.publish.mock.calls.map(([event]) => event.id)).toEqual([
      first,
      first,
    ]);
  },
);

async function savedNoRoleInvitation(
  t: ReturnType<typeof setup>,
  uncertain = true,
) {
  t.setFail("Old invitation result", uncertain);
  const outbox = t.session.outbox;
  if (!outbox) throw new Error("Expected membership outbox");
  const original = outbox.send({
    kind: 9000,
    content: "",
    tags: [
      ["h", t.id],
      ["p", t.person.pubkey],
    ],
  });
  await vi.waitFor(() =>
    expect(t.records()[0]?.delivery).toBe(uncertain ? "unknown" : "failed"),
  );
  t.legacy();
  t.restart();
  await t.ready();
  t.setFail("");
  return original;
}
it("does not replay a legacy Solo invitation that could now admit a Guest", async () => {
  const t = setup("solo", "public", "guest");
  await t.ready();
  const original = await savedNoRoleInvitation(t);
  await expect(t.managedAdd()).rejects.toThrow(/15-minute delivery window/i);
  expect(t.publish).toHaveBeenCalledOnce();
  expect(t.records()[0]).toMatchObject({
    event: { id: original },
    delivery: "unknown",
  });
  expect(t.records()[0]?.acknowledged).toBeUndefined();
  await expect(t.session.outbox?.dismiss(original)).rejects.toThrow(/Confirm/);
  t.restart();
  await t.ready();
  await expect(t.managedAdd()).rejects.toThrow(/15-minute delivery window/i);
  expect(t.publish).toHaveBeenCalledOnce();
});
it.each(["member", "admin"])(
  "confirms a recovered no-role invitation only after signed %s participation",
  async (role) => {
    const t = setup("solo", "public", "guest");
    await t.ready();
    const original = await savedNoRoleInvitation(t);
    t.confirmPerson(role);
    await t.managedAdd();
    expect(t.publish).toHaveBeenCalledOnce();
    expect(t.records()[0]).toMatchObject({
      event: { id: original },
      acknowledged: true,
    });
  },
);
it("leaves a recovered legacy Solo Guest to the single addition, outside any batch", async () => {
  const t = setup("solo", "public", "guest");
  await t.ready();
  await savedNoRoleInvitation(t);
  t.confirmPerson("guest");
  await expect(t.managedAdd()).rejects.toThrow(/remove them in People/i);
  t.restart();
  await t.ready();
  // This relay models only the person, so the others' batch leaves them be.
  t.setApply(false);
  // Requested in one turn, so the others share a batch.
  const [guest] = await Promise.allSettled(
    [t.person.pubkey, keypair().pubkey, keypair().pubkey].map((key) =>
      t.session.memberAdditions.add(t.id, key),
    ),
  );
  // Counting the Guest as added would hide that they can only read.
  expect(guest).toMatchObject({ status: "rejected" });
  expect(String((guest as PromiseRejectedResult).reason)).toMatch(
    /remove them in People/i,
  );
});
it("reports a recovered Guest and permits a fresh Member invite only after explicit removal", async () => {
  const t = setup("solo", "public", "guest");
  await t.ready();
  const original = await savedNoRoleInvitation(t);
  t.confirmPerson("guest");
  await expect(t.managedAdd()).rejects.toThrow(
    /remove them in People.*invite them again/i,
  );
  expect(t.publish).toHaveBeenCalledOnce();
  expect(t.records()[0]).toMatchObject({
    event: { id: original },
    acknowledged: true,
  });
  t.restart();
  await t.ready();
  await expect(t.managedAdd()).rejects.toThrow(/remove them in People/i);
  expect(t.publish).toHaveBeenCalledOnce();
  t.removePerson();
  await t.managedAdd();
  expect(t.publish).toHaveBeenCalledTimes(2);
  expect(t.publish.mock.calls[1]?.[0].id).not.toBe(original);
  expect(t.publish.mock.calls[1]?.[0].tags).toContainEqual(["role", "member"]);
});

it("preserves a legacy invitation while signed roles are unavailable", async () => {
  const t = setup("solo", "public", "guest");
  await t.ready();
  await savedNoRoleInvitation(t);
  t.confirmPerson("guest");
  t.setRolesAvailable(false);
  await expect(t.managedAdd()).rejects.toThrow(
    /access could not be confirmed/i,
  );
  expect(t.records()[0]?.acknowledged).toBeUndefined();
  expect(t.publish).toHaveBeenCalledOnce();
  t.setRolesAvailable(true);
  await expect(t.managedAdd()).rejects.toThrow(/remove them in People/i);
  expect(t.records()[0]?.acknowledged).toBe(true);
});
it("replaces a definitively failed no-role invitation only after explicit Outbox dismissal", async () => {
  const t = setup("solo", "public", "guest");
  await t.ready();
  const original = await savedNoRoleInvitation(t, false);
  await expect(t.managedAdd()).rejects.toThrow(/15-minute delivery window/i);
  expect(t.publish).toHaveBeenCalledOnce();
  await t.session.outbox?.dismiss(original);
  await t.managedAdd();
  expect(t.publish).toHaveBeenCalledTimes(2);
  expect(t.publish.mock.calls[1]?.[0].id).not.toBe(original);
  expect(t.publish.mock.calls[1]?.[0].tags).toContainEqual(["role", "member"]);
});

it("does not confirm a legacy invitation from stale roles during another member operation", async () => {
  const t = setup("solo", "public", "guest");
  await t.ready();
  await savedNoRoleInvitation(t);
  t.confirmPerson("member");
  await t.session.memberAdministration.refresh(t.id);
  const gate = t.holdRoleRead();
  const other = t.session.memberAdministration
    .run(t.id, {
      pubkey: t.person.pubkey,
      expectedRole: "member",
      role: "guest",
    })
    .catch(() => {});
  try {
    await gate.started;
    expect(t.session.memberAdministration.snapshot(t.id)).toMatchObject({
      status: "ready",
      operation: { status: "pending" },
    });
    await expect(t.managedAdd()).rejects.toThrow(
      /access could not be confirmed/i,
    );
    expect(t.records()[0]?.acknowledged).toBeUndefined();
    expect(t.publish).toHaveBeenCalledOnce();
  } finally {
    gate.release();
    await other;
  }
  await t.managedAdd();
  expect(t.records()[0]?.acknowledged).toBe(true);
  expect(t.publish).toHaveBeenCalledOnce();
});

it.each([false, true])(
  "retires an expired unapplied legacy invitation before a fresh Member grant (Retry=%s)",
  async (retry) => {
    const t = setup("solo", "public", "guest");
    await t.ready();
    const original = await savedNoRoleInvitation(t);
    const created = t.records()[0]?.event.created_at;
    if (created === undefined) throw new Error("Expected saved invitation");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime((created + 901) * 1000);
    await t.session.memberAdditions.add(
      t.id,
      t.person.pubkey,
      retry ? { retry: true } : {},
    );
    expect(t.publish).toHaveBeenCalledTimes(2);
    expect(t.publish.mock.calls[1]?.[0].id).not.toBe(original);
    expect(t.publish.mock.calls[1]?.[0].tags).toContainEqual([
      "role",
      "member",
    ]);
    expect(
      t.records().find((item) => item.event.id === original),
    ).toMatchObject({
      acknowledged: true,
    });
    t.restart();
    await t.ready();
    await t.managedAdd();
    expect(t.publish).toHaveBeenCalledTimes(2);
  },
);

function afterInvitationWindow(t: ReturnType<typeof setup>, seconds = 901) {
  const created = t.records()[0]?.event.created_at;
  if (created === undefined) throw new Error("Expected saved invitation");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime((created + seconds) * 1000);
}
it.each([false, true])(
  "Outbox Retry retires a recorded removal without granting, then Add invites once (restart=%s)",
  async (restart) => {
    const t = setup("solo", "public", "guest");
    await t.ready();
    const original = await savedNoRoleInvitation(t);
    t.recordOriginal();
    afterInvitationWindow(t);
    if (restart) {
      await t.session.read([{ kinds: [9000], ids: [original], limit: 1 }], {
        fresh: true,
      });
      t.restart();
      await t.ready();
    }
    await t.session.memberAdditions.add(t.id, t.person.pubkey, { retry: true });
    expect(t.publish).toHaveBeenCalledOnce();
    expect(t.records()).toHaveLength(1);
    expect(t.records()[0]).toMatchObject({
      event: { id: original },
      acknowledged: true,
    });
    expect(t.session.channels.list().channels[0]?.members).not.toContain(
      t.person.pubkey,
    );
    if (restart) {
      t.restart();
      await t.ready();
    }
    await t.session.memberAdditions.add(t.id, t.person.pubkey, { retry: true });
    expect(t.publish).toHaveBeenCalledOnce();
    await t.managedAdd();
    expect(t.publish).toHaveBeenCalledTimes(2);
    expect(t.publish.mock.calls[1]?.[0].id).not.toBe(original);
    expect(t.publish.mock.calls[1]?.[0].tags).toContainEqual([
      "role",
      "member",
    ]);
  },
);
it.each(["read", "roster", "storage"])(
  "Outbox Retry preserves recorded recovery on %s failure",
  async (failure) => {
    const t = setup("solo", "public", "guest");
    await t.ready();
    await savedNoRoleInvitation(t);
    t.recordOriginal();
    afterInvitationWindow(t);
    if (failure === "read") t.setInvitationReadFailure(true);
    else if (failure === "roster")
      t.onInvitationRead(() => t.setRosterFailure(true));
    else t.setAcknowledgementFailure(true);
    const retry = () =>
      t.session.memberAdditions.add(t.id, t.person.pubkey, { retry: true });
    await expect(retry()).rejects.toThrow();
    expect(t.records()[0]?.acknowledged).toBeUndefined();
    expect(t.publish).toHaveBeenCalledOnce();
    t.onInvitationRead(() => {});
    t.setRosterFailure(false);
    t.setInvitationReadFailure(false);
    t.setAcknowledgementFailure(false);
    t.restart();
    await t.ready();
    await retry();
    expect(t.records()[0]?.acknowledged).toBe(true);
    expect(t.publish).toHaveBeenCalledOnce();
  },
);
it.each([false, true])(
  "reconciles a recorded then removed invitation after restart=%s",
  async (restart) => {
    const t = setup("solo", "public", "guest");
    await t.ready();
    const original = await savedNoRoleInvitation(t);
    t.confirmPerson("guest");
    t.removePerson();
    t.recordOriginal();
    afterInvitationWindow(t);
    if (restart) {
      await t.session.read([{ kinds: [9000], ids: [original], limit: 1 }], {
        fresh: true,
      });
      t.restart();
      await t.ready();
    }
    await t.managedAdd();
    expect(t.publish).toHaveBeenCalledTimes(2);
    expect(t.publish.mock.calls[1]?.[0].id).not.toBe(original);
    expect(t.publish.mock.calls[1]?.[0].tags).toContainEqual([
      "role",
      "member",
    ]);
    expect(
      t.records().find((item) => item.event.id === original),
    ).toMatchObject({ acknowledged: true, delivery: "seen" });
    t.restart();
    await t.ready();
    await t.managedAdd();
    expect(t.publish).toHaveBeenCalledTimes(2);
  },
);
it.each(["read", "roster", "storage"])(
  "retains recorded recovery after %s failure and recovers on a later Add",
  async (failure) => {
    const t = setup("solo", "public", "guest");
    await t.ready();
    const original = await savedNoRoleInvitation(t);
    t.recordOriginal();
    afterInvitationWindow(t);
    await t.session.read([{ kinds: [9000], ids: [original], limit: 1 }], {
      fresh: true,
    });
    if (failure === "read") t.setInvitationReadFailure(true);
    else if (failure === "roster")
      t.onInvitationRead(() => t.setRosterFailure(true));
    else t.setAcknowledgementFailure(true);
    await expect(t.managedAdd()).rejects.toThrow();
    expect(t.records()[0]?.acknowledged).toBeUndefined();
    expect(t.publish).toHaveBeenCalledOnce();
    t.onInvitationRead(() => {});
    t.setRosterFailure(false);
    t.setInvitationReadFailure(false);
    t.setAcknowledgementFailure(false);
    t.restart();
    await t.ready();
    await t.managedAdd();
    expect(
      t.records().find((item) => item.event.id === original)?.acknowledged,
    ).toBe(true);
    expect(t.publish).toHaveBeenCalledTimes(2);
  },
);
it.each(["read failure", "storage failure"])(
  "preserves expired legacy recovery after %s",
  async (failure) => {
    const t = setup("solo", "public", "guest");
    await t.ready();
    const original = await savedNoRoleInvitation(t);
    afterInvitationWindow(t);
    if (failure === "read failure") t.setInvitationReadFailure(true);
    if (failure === "storage failure") t.setAcknowledgementFailure(true);
    await expect(t.managedAdd()).rejects.toThrow();
    expect(t.publish).toHaveBeenCalledOnce();
    expect(t.records()[0]).toMatchObject({
      event: { id: original },
      delivery: "unknown",
    });
    expect(t.records()[0]?.acknowledged).toBeUndefined();
    t.restart();
    await t.ready();
    await expect(t.managedAdd()).rejects.toThrow();
    expect(t.publish).toHaveBeenCalledOnce();
  },
);
it("does not replace at the inclusive expiry boundary and confirms strong ID absence afterward", async () => {
  const t = setup("solo", "public", "guest");
  await t.ready();
  const original = await savedNoRoleInvitation(t);
  afterInvitationWindow(t, 900);
  await expect(t.managedAdd()).rejects.toThrow(/15-minute/);
  expect(t.invitationReads).toHaveLength(0);
  afterInvitationWindow(t);
  await t.managedAdd();
  expect(t.invitationReads).toEqual([
    [
      {
        kinds: [9000],
        ids: [original],
        authors: [t.viewer.pubkey],
        limit: 1,
        consistency: "strong",
      },
    ],
  ]);
  expect(t.publish).toHaveBeenCalledTimes(2);
});
it.each([false, true])(
  "rechecks membership instead of overwriting a joined Guest when recorded=%s",
  async (recorded) => {
    const t = setup("solo", "public", "guest");
    await t.ready();
    await savedNoRoleInvitation(t);
    afterInvitationWindow(t);
    if (recorded) t.recordOriginal();
    t.onInvitationRead(() => t.confirmPerson("guest"));
    await expect(t.managedAdd()).rejects.toThrow(/remove them in People/);
    expect(t.publish).toHaveBeenCalledOnce();
    expect(t.records()[0]?.acknowledged).toBe(true);
  },
);

/** A private channel whose relay applies every `p` a kind:9000 names, or only
 * the first, as a relay without batch support does. */
function batchSetup(
  applyAll = true,
  stored: (
    viewer: ReturnType<typeof keypair>,
    channelId: string,
  ) => readonly OutgoingEvent[] = () => [],
) {
  const viewer = keypair(),
    relay = keypair(),
    agent = keypair();
  const id = "33333333-3333-4333-8333-333333333333";
  let members = [viewer.pubkey];
  let clock = 1700000000;
  let records = stored(viewer, id);
  const published: RelayEvent[] = [];
  let onPublish: (event: RelayEvent) => unknown = () => {};
  let onSign: () => void | Promise<void> = () => {};
  let onLockWait = () => {};
  let onJournalRead: () => void | Promise<void> = () => {};
  let onJournalSave: (next: readonly OutgoingEvent[]) => void = () => {};
  let rosterReads = 0;
  let failRosterRead = 0;
  let rosterDown = false;
  const publish = vi.fn(async (event: RelayEvent) => {
    await onPublish(event);
    const named = event.tags.flatMap(([tag, value]) =>
      tag === "p" && value ? [value] : [],
    );
    members = [...new Set([...members, ...named.slice(0, applyAll ? 100 : 1)])];
    clock++;
    published.push(event);
  });
  const transport: Parameters<typeof createRelaySession>[0] = {
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    media: () => undefined,
    readAgentLibrary: async () => ({
      definitions: [],
      identities: [{ pubkey: agent.pubkey, name: "Agent" }],
    }),
    writer: {
      kinds: [9, 9000, 9007],
      sign: async (template) => {
        await onSign();
        return signed(viewer, template);
      },
      publish: async (event) => {
        await publish(event);
      },
    },
    query: async (filters) => {
      if (filters.some((filter) => filter.kinds?.includes(39002)))
        if (++rosterReads === failRosterRead || rosterDown)
          throw new Error("Roster unavailable");
      return [
        signed(relay, {
          kind: 39000,
          content: "",
          tags: [
            ["d", id],
            ["t", "stream"],
            ["private"],
            ["join_role", "guest"],
            ["name", "Design"],
          ],
        }),
        roster(relay, id, members, clock),
      ].filter((event) =>
        filters.some((filter) => matchesEvent(event, filter)),
      );
    },
  };
  const locks = new Map<string, Promise<unknown>>();
  const storage: OutboxStorage = {
    lock(id, run) {
      const before = locks.get(id);
      if (before) onLockWait();
      const work = (before ?? Promise.resolve()).then(run, run);
      locks.set(id, work);
      const clear = () => {
        if (locks.get(id) === work) locks.delete(id);
      };
      void work.then(clear, clear);
      return work;
    },
    async load(options) {
      if (options?.readOnly) await onJournalRead();
      return records;
    },
    save: (next) => {
      onJournalSave(next);
      records = structuredClone(next);
    },
  };
  const openOwner = () => {
    const owner = createRelaySession(transport, { outboxStorage: storage });
    cleanups.push(owner.dispose);
    return owner;
  };
  const { session, dispose } = openOwner();
  return {
    session,
    dispose,
    openWindow(saved?: readonly OutgoingEvent[]) {
      if (saved) records = saved;
      return openOwner().session;
    },
    id,
    agent,
    published,
    publish,
    records: () => records,
    dismissInAnotherWindow(id: string) {
      records = records.filter((item) => item.event.id !== id);
    },
    members: () => members,
    /** Runs as the relay receives each write, e.g. another owner's admission. */
    onPublish(run: typeof onPublish) {
      onPublish = run;
    },
    onSign(run: typeof onSign) {
      onSign = run;
    },
    onLockWait(run: typeof onLockWait) {
      onLockWait = run;
    },
    onJournalRead(run: typeof onJournalRead) {
      onJournalRead = run;
    },
    onJournalSave(run: typeof onJournalSave) {
      onJournalSave = run;
    },
    /** Fails the relay's nth roster read from now. */
    failRosterRead(nth: number) {
      failRosterRead = rosterReads + nth;
    },
    /** Fails every roster read until restored. */
    rosterDown(down: boolean) {
      rosterDown = down;
    },
    admit(key: string) {
      members = [...members, key];
      clock++;
    },
    async ready(view = session) {
      view.channels.ensureList();
      await vi.waitFor(() => expect(view.channels.list().status).toBe("ready"));
      await view.agentChoices.refresh();
    },
    addAll: (keys: readonly string[]) =>
      Promise.all(keys.map((key) => session.memberAdditions.add(id, key))),
  };
}
const people = (count: number) =>
  Array.from({ length: count }, () => keypair().pubkey);

function gate<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

async function exerciseMembershipImport(rateLimited: boolean) {
  const viewer = keypair();
  const relay = keypair();
  const recipients = people(2);
  const ordinaryChannel = crypto.randomUUID();
  const channels = new Map(
    Array.from({ length: 301 }, (_, index) => {
      const id: string = index === 300 ? ordinaryChannel : crypto.randomUUID();
      const members = recipients.slice(0, (index % 2) + 1);
      return [
        id,
        {
          members,
          applyAll: index % 4 !== 1,
          metadata: signed(relay, {
            kind: 39000,
            content: "",
            tags: [
              ["d", id],
              ["t", "stream"],
              ["private"],
              ["name", `Room ${index}`],
            ],
          }),
          roster: roster(relay, id, [viewer.pubkey], 10),
          added: new Set<string>(),
        },
      ];
    }),
  );
  let confirming = false;
  const releaseConfirmation = gate();
  const published = new Map<string, RelayEvent>();
  let throttled = rateLimited;
  const locks = new Map<string, Promise<unknown>>();
  let records: readonly OutgoingEvent[] = [];
  let peakPending = 0;
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      media: () => undefined,
      query: async (filters) => {
        const ids = new Set(filters.flatMap((filter) => filter["#d"] ?? []));
        if (
          ids.size &&
          filters.some((filter) => filter.kinds?.includes(39002))
        ) {
          if ([...ids].some((id) => channels.get(id)?.added.size)) {
            confirming = true;
            await releaseConfirmation.promise;
          }
        }
        return [...channels]
          .filter(([id]) => !ids.size || ids.has(id))
          .flatMap(([, channel]) => [channel.metadata, channel.roster])
          .filter((event) =>
            filters.some((filter) => matchesEvent(event, filter)),
          );
      },
      writer: {
        kinds: [9, 9000, 9007],
        sign: async (template) => signed(viewer, template),
        publish: async (event) => {
          if (throttled && event.kind === 9000)
            throw new PublishRejected("rate-limited: membership import");
          published.set(event.id, event);
          if (event.kind !== 9000) return;
          const id = event.tags.find(([tag]) => tag === "h")?.[1];
          const channel = channels.get(id ?? "");
          assert(id && channel);
          const added = event.tags.flatMap(([tag, key]) =>
            tag === "p" && key ? [key] : [],
          );
          for (const key of channel.applyAll ? added : added.slice(0, 1))
            channel.added.add(key);
          channel.roster = roster(
            relay,
            id,
            [viewer.pubkey, ...channel.added],
            10 + channel.added.size,
          );
        },
      },
    },
    {
      outboxStorage: {
        lock(id, run) {
          const work = (locks.get(id) ?? Promise.resolve()).then(run, run);
          locks.set(id, work);
          const clear = () => {
            if (locks.get(id) === work) locks.delete(id);
          };
          void work.then(clear, clear);
          return work;
        },
        load: () => records,
        save(next) {
          records = next;
          peakPending = Math.max(
            peakPending,
            records.filter(
              (item) => item.event.kind === 9000 && !item.acknowledged,
            ).length,
          );
        },
      },
    },
  );
  let additions: Promise<PromiseSettledResult<void>[]> | undefined;
  try {
    const { session } = owner;
    session.channels.ensureList();
    await vi.waitFor(() =>
      expect(session.channels.list().status).toBe("ready"),
    );
    additions = Promise.allSettled(
      [...channels].flatMap(([id, channel]) =>
        id === ordinaryChannel
          ? []
          : channel.members.map((pubkey) =>
              session.memberAdditions.add(id, pubkey, {
                migration: "example-import",
              }),
            ),
      ),
    );
    if (rateLimited) {
      const refused = await additions;
      expect(refused.every((result) => result.status === "rejected")).toBe(
        true,
      );
      throttled = false;
    } else {
      await vi.waitFor(() => expect(confirming).toBe(true), {
        timeout: 10_000,
      });
    }
    const sent = session.messages.send(ordinaryChannel, "Checking in");
    await vi.waitFor(() =>
      expect(published.get(sent)?.content).toBe("Checking in"),
    );
    releaseConfirmation.resolve();
    if (rateLimited) {
      expect(peakPending).toBe(128);
      const single = records.find(
        (item) =>
          item.refused &&
          item.event.tags.filter(([tag]) => tag === "p").length === 1,
      );
      const channelId = single?.event.tags.find(([tag]) => tag === "h")?.[1];
      const member = single?.event.tags.find(([tag]) => tag === "p")?.[1];
      assert(single && channelId && member);
      await session.memberAdditions.add(channelId, member, {
        migration: "example-import",
        retry: true,
      });
      expect(published.get(single.event.id)).toEqual(single.signed);
      expect(records.filter((item) => item.refused)).toHaveLength(127);
      return;
    }
    const settled = await additions;
    expect(settled.filter((result) => result.status === "rejected")).toEqual(
      [],
    );
    expect(
      [...published.values()].filter((event) => event.kind === 9000),
    ).toHaveLength(375);
    for (const [id, channel] of channels)
      if (id !== ordinaryChannel)
        expect(channel.added).toEqual(new Set(channel.members));
    expect(peakPending).toBeLessThanOrEqual(8);
    expect(
      records.filter((item) => item.event.kind === 9000 && !item.acknowledged),
    ).toEqual([]);
  } finally {
    releaseConfirmation.resolve();
    owner.dispose();
    await additions;
  }
}

it.each([false, true])(
  "preserves Send during a 300-channel import (throttled=%s)",
  exerciseMembershipImport,
  20_000,
);

it("adds people requested together in one write per role and 100 people", async () => {
  const t = batchSetup();
  await t.ready();
  const humans = people(101);
  await t.addAll([...humans, t.agent.pubkey]);
  expect(
    t.published.map((event) => [
      event.tags.filter(([tag]) => tag === "p").length,
      event.tags.find(([tag]) => tag === "role")?.[1],
    ]),
  ).toEqual([
    [100, "member"],
    [1, "member"],
    [1, "bot"],
  ]);
  expect(t.members()).toEqual(
    expect.arrayContaining([...humans, t.agent.pubkey]),
  );
  expect(t.session.memberAdditions.snapshot()).toEqual([]);
  expect(t.records().filter((item) => !item.acknowledged)).toEqual([]);
});

it.each([undefined, "slack"])(
  "adds missed people individually on a legacy relay (migration=%s)",
  async (migration) => {
    const t = batchSetup(false);
    await t.ready();
    const [first = "", second = "", third = ""] = people(3);
    await Promise.all(
      [first, second, third].map((key) =>
        t.session.memberAdditions.add(t.id, key, { migration }),
      ),
    );
    expect(
      t.published.map((event) =>
        event.tags.flatMap(([tag, value]) => (tag === "p" ? [value] : [])),
      ),
    ).toEqual([[first, second, third], [second], [third]]);
    for (const event of t.published) {
      expect(verifyEvent(structuredClone(event))).toBe(true);
      expect(event.tags.filter(([tag]) => tag === "migration")).toEqual(
        migration === undefined ? [] : [["migration", "slack"]],
      );
    }
    expect(t.members()).toEqual(expect.arrayContaining([first, second, third]));
    expect(t.session.memberAdditions.snapshot()).toEqual([]);
  },
);

it("sends separate signed membership batches for each source", async () => {
  const t = batchSetup();
  await t.ready();
  const [a = "", b = "", c = "", d = "", e = "", f = ""] = people(6);
  await Promise.all([
    t.session.memberAdditions.add(t.id, a, { migration: "slack" }),
    t.session.memberAdditions.add(t.id, b),
    t.session.memberAdditions.add(t.id, c, { migration: "example-import" }),
    t.session.memberAdditions.add(t.id, d, { migration: "slack" }),
    t.session.memberAdditions.add(t.id, e),
    t.session.memberAdditions.add(t.id, f, { migration: "example-import" }),
  ]);
  expect(t.published).toHaveLength(3);
  expect(
    t.published.map(({ tags }) =>
      tags.filter(([tag]) => tag === "p" || tag === "migration"),
    ),
  ).toEqual(
    expect.arrayContaining([
      [
        ["p", a],
        ["p", d],
        ["migration", "slack"],
      ],
      [
        ["p", b],
        ["p", e],
      ],
      [
        ["p", c],
        ["p", f],
        ["migration", "example-import"],
      ],
    ]),
  );
});

it.each([
  [
    429,
    { error: "rate-limited: quota exceeded; retry in 5s" },
    "rate-limited: quota exceeded; retry in 5s",
  ],
  [502, {}, "Relay delivery could not be confirmed (502)"],
] as const)(
  "stops a migration batch after HTTP delivery fails (%s)",
  async (status, refusal, message) => {
    const t = batchSetup();
    await t.ready();
    t.onPublish((event) =>
      acceptPublish(Response.json(refusal, { status }), event.id),
    );
    const members = [...people(2), t.agent.pubkey];
    const add = () =>
      Promise.allSettled(
        members.map((key) =>
          t.session.memberAdditions.add(t.id, key, { migration: "slack" }),
        ),
      );
    const results = await add();
    expect(results).toEqual(
      Array.from({ length: 3 }, () => ({
        status: "rejected",
        reason: new Error(message),
      })),
    );
    expect(t.publish).toHaveBeenCalledOnce();
    const [event] = t.publish.mock.lastCall ?? [];
    expect(event?.tags.filter(([tag]) => tag === "p")).toHaveLength(2);
    expect(event?.tags).toContainEqual(["migration", "slack"]);
    const [saved] = t.records().filter((item) => !item.acknowledged);
    expect(saved?.signed).toEqual(structuredClone(event));
    await add();
    expect(
      t.publish.mock.calls.map(([attempt]) => structuredClone(attempt)),
    ).toEqual([saved?.signed, saved?.signed]);
    expect(t.records().filter((item) => !item.acknowledged)).toHaveLength(1);
  },
);

it.each([
  { missing: 1, dismissed: true },
  { missing: 2, dismissed: true },
  { missing: 1, dismissed: false },
  { missing: 2, dismissed: false },
])(
  "Retry checks batch ownership with $missing missing and dismissed=$dismissed",
  async ({ missing, dismissed }) => {
    const t = batchSetup();
    await t.ready();
    const members = people(3);
    const add = (batchReceipt?: string) =>
      Promise.allSettled(
        members.map((key) =>
          t.session.memberAdditions.add(t.id, key, {
            migration: "slack",
            batchReceipt,
          }),
        ),
      );
    t.onPublish(() => {
      throw new PublishRejected("Not sent");
    });
    const initial = await add();
    expect(initial.every((result) => result.status === "rejected")).toBe(true);
    const [original] = t.records();
    if (!original) throw new Error("Expected the saved batch");
    for (const key of members.slice(missing)) t.admit(key);
    if (dismissed) t.dismissInAnotherWindow(original.event.id);
    t.onPublish(() => {});
    await add(original.event.id);
    if (dismissed) expect(t.publish).toHaveBeenCalledOnce();
    else {
      expect(t.publish).toHaveBeenCalledTimes(2);
      expect(t.published[0]?.tags).toContainEqual(["migration", "slack"]);
      expect(t.published[0]?.tags.filter(([kind]) => kind === "p")).toEqual(
        members.slice(0, missing).map((key) => ["p", key]),
      );
    }
    expect(t.session.outbox?.snapshot()).toEqual([]);
  },
);

it.each([
  { applyAll: true, count: 128, outboxRetry: true, hasSuccessor: false },
  { applyAll: false, count: 128, outboxRetry: true, hasSuccessor: false },
  { applyAll: true, count: 128, outboxRetry: false, hasSuccessor: false },
  { applyAll: true, count: 144, outboxRetry: false, hasSuccessor: true },
  { applyAll: false, count: 144, outboxRetry: false, hasSuccessor: true },
  { applyAll: false, count: 144, outboxRetry: false, hasSuccessor: false },
  { applyAll: false, count: 144, outboxRetry: true, hasSuccessor: false },
  { applyAll: false, count: 145, outboxRetry: true, hasSuccessor: false },
  { applyAll: true, count: 145, outboxRetry: false, hasSuccessor: false },
  {
    applyAll: false,
    count: 143,
    outboxRetry: true,
    hasSuccessor: false,
    interrupt: "last slot",
  },
  {
    applyAll: false,
    count: 144,
    outboxRetry: true,
    hasSuccessor: false,
    interrupt: "replay",
  },
  {
    applyAll: false,
    count: 144,
    outboxRetry: true,
    hasSuccessor: false,
    interrupt: "signed",
  },
  {
    applyAll: false,
    count: 144,
    outboxRetry: false,
    hasSuccessor: false,
    interrupt: "signed expiry",
  },
  {
    applyAll: false,
    count: 1,
    outboxRetry: true,
    hasSuccessor: false,
    interrupt: "shared bytes",
  },
  {
    applyAll: true,
    count: 120,
    outboxRetry: true,
    hasSuccessor: false,
    interrupt: "upgrade bytes",
  },
  {
    applyAll: false,
    count: 144,
    outboxRetry: true,
    hasSuccessor: false,
    interrupt: "save",
  },
  {
    applyAll: false,
    count: 144,
    outboxRetry: true,
    hasSuccessor: false,
    interrupt: "publish",
  },
  {
    applyAll: false,
    count: 144,
    outboxRetry: false,
    hasSuccessor: false,
    interrupt: "sign",
  },
  {
    applyAll: false,
    count: 144,
    outboxRetry: true,
    hasSuccessor: false,
    interrupt: "sign",
  },
  {
    applyAll: false,
    count: 144,
    outboxRetry: false,
    hasSuccessor: false,
    interrupt: "expiry",
  },
])(
  "recovers a full-budget migration batch and preserves Send (batch relay=$applyAll, receipts=$count, Outbox Retry=$outboxRetry, successor=$hasSuccessor, interrupted=$interrupt)",
  async ({ applyAll, count, outboxRetry, hasSuccessor, interrupt }) => {
    const signedRestart =
      interrupt === "signed" || interrupt === "signed expiry";
    const upgradedJournal = interrupt === "upgrade bytes";
    const recipients = people(
      interrupt === "sign" && !outboxRetry
        ? 4
        : signedRestart || interrupt === "last slot" || interrupt === "replay"
          ? 3
          : 2,
    );
    const t = batchSetup(applyAll, (viewer, channelId) => {
      const records: OutgoingEvent[] = [];
      for (let index = 0; index < count; index++) {
        const predecessor =
          hasSuccessor && index === 1 ? records[0] : undefined;
        // This older journal has only about 3 KiB left for a message.
        const sourceLength = upgradedJournal
          ? index === 28
            ? 29_600
            : index > 0 && index < 28
              ? 30 * 1024
              : 0
          : index > 1 && index <= (count > 144 ? 25 : 18)
            ? 30 * 1024
            : 0;
        const event = signed(viewer, {
          kind: 9000,
          content: "",
          created_at:
            Math.floor(Date.now() / 1000) -
            (interrupt === "replay" && index === 0 ? 1 : 16 * 60) +
            Number(!!predecessor),
          tags: [
            ["h", index === 0 || predecessor ? channelId : crypto.randomUUID()],
            ...recipients.map((key) => ["p", key]),
            ["role", "member"],
            [
              "migration",
              sourceLength ? "m".repeat(sourceLength) : "example-import",
            ],
            ["client-id", crypto.randomUUID()],
          ],
        });
        records.push({
          event,
          signed: event,
          delivery: "unknown",
          recovery: {
            key: `member-add:batch:${crypto.randomUUID()}`,
            value: predecessor?.event.id ?? "1",
          },
        });
      }
      if (interrupt === "shared bytes")
        for (let index = 0; index < 95; index++) {
          const event = signed(viewer, {
            kind: 9,
            content: `${index}: ${"m".repeat(9740)}`,
            tags: [["h", channelId]],
          });
          records.push({ event, signed: event, delivery: "failed" });
        }
      return records;
    });
    await t.ready();
    const original = t.records()[0];
    assert(original);
    const messages = t.records().filter((item) => item.event.kind === 9);
    const start = (
      session = t.session,
      batchReceipt = outboxRetry ? original.event.id : undefined,
    ) =>
      recipients.map((pubkey) =>
        session.memberAdditions.add(t.id, pubkey, {
          migration: "example-import",
          batchReceipt,
        }),
      );
    const successor = hasSuccessor ? t.records()[1] : undefined;
    if (successor) {
      let failed = false;
      t.onJournalSave((next) => {
        if (
          !next.find((item) => item.event.id === successor.event.id)
            ?.acknowledged
        )
          return;
        expect(
          next.some(
            (item) =>
              item.recovery?.value === original.event.id &&
              item.event.id !== successor.event.id,
          ),
        ).toBe(true);
        if (!failed) {
          failed = true;
          throw new Error("Journal unavailable");
        }
        t.onJournalSave(() => {});
      });
      expect(await Promise.allSettled(start())).toEqual(
        recipients.map(() => ({
          status: "rejected",
          reason: new Error("Journal unavailable"),
        })),
      );
      expect(
        t.records().find((item) => item.event.id === successor.event.id),
      ).toEqual(structuredClone(successor));
      expect(t.publish).not.toHaveBeenCalled();
    }
    let previous = original.event.id;
    let swappedAtFirstPublish: boolean | undefined;
    t.onPublish((event) => {
      if (event.kind !== 9000) return;
      const rows = t.records();
      const current = rows.find((item) => item.event.id === event.id);
      expect(current?.recovery).toBeDefined();
      if (interrupt === "shared bytes" || upgradedJournal) {
        swappedAtFirstPublish ??= rows.some(
          (item) => item.event.id === original.event.id && item.acknowledged,
        );
      } else if (count >= 144 && !hasSuccessor) {
        if (event.id !== previous)
          expect(
            rows.find((item) => item.event.id === previous)?.acknowledged,
          ).toBe(true);
        expect(
          rows.filter((item) => item.event.kind === 9000 && item.recovery),
        ).toHaveLength(count);
      } else if (!t.published.some((item) => item.kind === 9000)) {
        expect(
          rows.find((item) => item.event.id === original.event.id)
            ?.acknowledged,
        ).toBeUndefined();
      }
      const failPublish =
        interrupt === "publish" &&
        previous !== original.event.id &&
        previous !== event.id;
      previous = event.id;
      if (failPublish)
        throw new PublishRejected("Legacy relay refused the last invitation");
    });
    if (interrupt !== "shared bytes") {
      const message = t.session.messages.send(t.id, "Can still send");
      await vi.waitFor(() =>
        expect(t.published.some((event) => event.id === message)).toBe(true),
      );
    }
    if (signedRestart) {
      const publishing = gate();
      const received = gate<RelayEvent>();
      const [first] = recipients;
      assert(first);
      t.onPublish(async (event) => {
        if (interrupt === "signed") t.admit(first);
        received.resolve(event);
        await publishing.promise;
        throw new Error("Window closed during publish");
      });
      const initial = Promise.allSettled(start());
      let journalAtClose: readonly OutgoingEvent[];
      let publishedId: string;
      try {
        const event = await Promise.race([
          received.promise,
          initial.then(() => {
            throw new Error(
              "Addition stopped before publishing the signed batch",
            );
          }),
        ]);
        journalAtClose = t.records();
        publishedId = event.id;
        t.dispose();
      } finally {
        publishing.resolve();
      }
      expect(
        (await initial).every((result) => result.status === "rejected"),
      ).toBe(true);
      const interrupted = journalAtClose.find(
        (item) => item.event.id === publishedId,
      );
      assert(interrupted?.signed);
      expect(interrupted.delivery).toBe("sending");
      if (interrupt === "signed expiry") {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime((interrupted.event.created_at + 16 * 60) * 1000);
      }
      t.onPublish(() => {});
      // A crash leaves the journal at the last save before shutdown.
      const restarted = t.openWindow(journalAtClose);
      t.onJournalSave((next) => {
        const saved = t.records().find((item) => item.event.id === publishedId);
        const updated = next.find((item) => item.event.id === publishedId);
        if (
          saved?.delivery === "sending" &&
          updated?.delivery === "unknown" &&
          !updated.acknowledged
        )
          throw new Error("Journal still holds the interrupted delivery");
      });
      await t.ready(restarted);
      expect(
        t.records().find((item) => item.event.id === publishedId)?.delivery,
      ).toBe("sending");
      await Promise.all(
        start(restarted, outboxRetry ? interrupted.event.id : undefined),
      );
      expect(t.published.find((item) => item.kind === 9000)?.id).not.toBe(
        interrupted.event.id,
      );
    } else if (interrupt === "sign" || interrupt === "expiry") {
      const release = gate();
      let signing = false;
      t.onSign(() => {
        signing = true;
        return release.promise;
      });
      const initial = Promise.allSettled(start());
      try {
        await vi.waitFor(() => expect(signing).toBe(true));
        t.dispose();
      } finally {
        release.resolve();
      }
      expect(
        (await initial).every((result) => result.status === "rejected"),
      ).toBe(true);
      const saved = t
        .records()
        .find((item) => item.recovery?.key === original.recovery?.key);
      assert(saved);
      expect(saved.signed).toBeUndefined();
      expect(
        t.records().find((item) => item.event.id === original.event.id)
          ?.acknowledged,
      ).toBe(true);
      expect(t.published.filter((event) => event.kind === 9000)).toHaveLength(
        0,
      );
      previous = saved.event.id;
      if (interrupt === "expiry") {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime((saved.event.created_at + 16 * 60) * 1000);
      }
      const restarted = t.openWindow();
      await t.ready(restarted);
      await Promise.all(
        start(restarted, outboxRetry ? saved.event.id : undefined),
      );
      const first = t.published.find((event) => event.kind === 9000);
      if (interrupt === "expiry") expect(first?.id).not.toBe(saved.event.id);
      else expect(first?.id).toBe(saved.event.id);
    } else if (interrupt === "save") {
      t.onJournalSave((next) => {
        if (
          previous === original.event.id ||
          !next.find((item) => item.event.id === previous)?.acknowledged
        )
          return;
        t.onJournalSave(() => {});
        throw new Error("Journal unavailable during fallback");
      });
      expect(await Promise.allSettled(start())).toEqual(
        recipients.map(() => ({
          status: "rejected",
          reason: new Error("Journal unavailable during fallback"),
        })),
      );
      expect(t.published.filter((event) => event.kind === 9000)).toHaveLength(
        1,
      );
      expect(
        t.records().find((item) => item.event.id === previous)?.recovery,
      ).toEqual(original.recovery);
      const restarted = t.openWindow();
      await t.ready(restarted);
      await Promise.all(start(restarted, previous));
    } else if (interrupt === "publish") {
      expect(await Promise.allSettled(start())).toEqual(
        recipients.map(() => ({
          status: "rejected",
          reason: new Error("Legacy relay refused the last invitation"),
        })),
      );
      const last = recipients.find((key) => !t.members().includes(key));
      assert(last);
      const unfinished = previous;
      await t.session.memberAdditions.add(t.id, last, {
        migration: "example-import",
        retry: true,
      });
      expect(t.published.at(-1)?.id).toBe(unfinished);
    } else await Promise.all(start());
    expect(t.members()).toEqual(expect.arrayContaining(recipients));
    if (interrupt === "shared bytes" || upgradedJournal)
      expect(swappedAtFirstPublish).toBe(true);
    if (interrupt === "shared bytes") {
      expect(t.records().filter((item) => item.event.kind === 9)).toEqual(
        structuredClone(messages),
      );
    }
    expect(t.published.filter((event) => event.kind === 9000)).toHaveLength(
      applyAll ? 1 : recipients.length - Number(interrupt === "signed"),
    );
    expect(
      t
        .records()
        .filter(
          (item) =>
            item.recovery &&
            item.event.tags.some(
              ([tag, value]) => tag === "h" && value === t.id,
            ),
        ),
    ).toEqual([]);
  },
);

it.each([1, 2])(
  "preserves Send after unconfirmed retries of older %i-person batches",
  async (batchSize) => {
    const batches = Array.from({ length: 23 }, () => people(batchSize));
    const otherPeople = people(2);
    const importSource = "m".repeat(30 * 1024);
    const t = batchSetup(true, (viewer, channelId) =>
      Array.from({ length: 120 }, (_, index) => {
        const members = batches[index];
        const event = signed(viewer, {
          kind: 9000,
          content: "",
          created_at: Math.floor(Date.now() / 1000) - 16 * 60,
          tags: [
            ["h", members ? channelId : crypto.randomUUID()],
            ...(members ?? otherPeople).map((key) => ["p", key]),
            ["role", "member"],
            [
              "migration",
              index < 27
                ? importSource
                : index === 27
                  ? "m".repeat(batchSize === 1 ? 31_109 : 29_430)
                  : "example-import",
            ],
            ["client-id", crypto.randomUUID()],
          ],
        });
        return {
          event,
          signed: event,
          delivery: "unknown",
          recovery: {
            key: `member-add:batch:${crypto.randomUUID()}`,
            value: "1",
          },
        };
      }),
    );
    await t.ready();
    const saved = t.records().slice(0, batches.length);
    t.onPublish((event) => {
      if (event.kind === 9000) throw new Error("Membership write unavailable");
    });
    for (const [index, members] of batches.entries()) {
      const receipt = saved[index];
      assert(receipt);
      const results = await Promise.allSettled(
        members.map((pubkey) =>
          t.session.memberAdditions.add(t.id, pubkey, {
            migration: importSource,
            batchReceipt: receipt.event.id,
          }),
        ),
      );
      for (const result of results) {
        assert(result.status === "rejected");
        expect(result.reason).toMatchObject({
          message: "Membership write unavailable",
        });
      }
    }
    const unresolved = t.records().filter((item) => item.recovery);
    expect(unresolved).toHaveLength(120);
    expect(
      unresolved.some((item) =>
        saved.some((old) => item.event.id === old.event.id),
      ),
    ).toBe(false);
    const message = t.session.messages.send(t.id, "Can still send after Retry");
    await vi.waitFor(() =>
      expect(t.published.some((event) => event.id === message)).toBe(true),
    );
    if (batchSize === 1) {
      const [pubkey] = batches[0] ?? [];
      assert(pubkey);
      const renewed = unresolved.find((item) =>
        item.event.tags.some(([tag, value]) => tag === "p" && value === pubkey),
      );
      assert(renewed?.signed);
      t.onPublish(() => {});
      const restarted = t.openWindow();
      await t.ready(restarted);
      await restarted.memberAdditions.add(t.id, pubkey, {
        migration: importSource,
      });
      expect(t.published.at(-1)?.id).toBe(renewed.event.id);
      expect(t.members()).toContain(pubkey);
    }
  },
);

it("reuses the signed narrowed batch across windows and successive roster changes", async () => {
  const t = batchSetup();
  await t.ready();
  const members = people(4);
  const add = (
    batchReceipt?: string,
    session = t.session,
    requested = members,
  ) =>
    Promise.allSettled(
      requested.map((key) =>
        session.memberAdditions.add(t.id, key, {
          migration: "slack",
          batchReceipt,
        }),
      ),
    );
  t.onPublish(() => {
    throw new PublishRejected("Not sent");
  });
  await add();
  const [original] = t.records();
  if (!original) throw new Error("Expected the saved batch");
  const stale = t.openWindow();
  await t.ready(stale);
  t.admit(members[0] ?? "");
  await add(original.event.id);
  await add(original.event.id, stale);
  const smaller = t.publish.mock.calls[1]?.[0];
  if (!smaller) throw new Error("Expected a narrowed batch");
  t.admit(members[1] ?? "");
  await add(smaller.id, stale, members.slice(1));
  await add(original.event.id);
  const narrowest = t.publish.mock.calls[3]?.[0];
  expect(narrowest?.tags.filter(([tag]) => tag === "p")).toEqual(
    members.slice(2).map((key) => ["p", key]),
  );
  expect(t.publish.mock.calls.map(([event]) => event.id)).toEqual([
    original.event.id,
    smaller.id,
    smaller.id,
    narrowest?.id,
    narrowest?.id,
  ]);
  expect(t.records()).toHaveLength(3);
  t.dismissInAnotherWindow(original.event.id);
  await add(original.event.id);
  expect(t.publish).toHaveBeenCalledTimes(5);
});

it("waits for the original batch when a different window loaded it before signing", async () => {
  const t = batchSetup();
  await t.ready();
  const members = people(3);
  const signing = gate();
  const signed = gate();
  const delivery = gate();
  const receipt = gate();
  const retryProgress = gate<string>();
  t.onSign(() => {
    signing.resolve();
    return signed.promise;
  });
  const add = (session: RelaySession, batchReceipt?: string) =>
    Promise.allSettled(
      members.map((key) =>
        session.memberAdditions.add(t.id, key, {
          migration: "slack",
          batchReceipt,
        }),
      ),
    );
  const initial = add(t.session);
  let retry: ReturnType<typeof add> | undefined;
  try {
    await signing.promise;
    const original = t.records()[0];
    if (!original) throw new Error("Expected the original batch intent");
    expect(original.signed).toBeUndefined();
    const stale = t.openWindow();
    await t.ready(stale);
    t.admit(members[0] ?? "");
    t.onPublish((event) => {
      if (event.id !== original.event.id) {
        retryProgress.resolve("sent a replacement");
        return;
      }
      delivery.resolve();
      return receipt.promise;
    });
    signed.resolve();
    await delivery.promise;
    t.onLockWait(() => retryProgress.resolve("waited for delivery"));
    retry = add(stale, original.event.id);
    expect(await retryProgress.promise).toBe("waited for delivery");
  } finally {
    signed.resolve();
    receipt.resolve();
    await initial;
    if (retry)
      expect(await retry).toEqual(
        members.map(() => ({ status: "fulfilled", value: undefined })),
      );
  }
  expect(t.publish).toHaveBeenCalledOnce();
});

it("retries the exact labeled single after restart and refuses a different source", async () => {
  const t = setup();
  await t.ready();
  const add = (options?: Parameters<typeof t.session.memberAdditions.add>[2]) =>
    t.session.memberAdditions.add(t.id, t.person.pubkey, options);
  t.setFail("Connection lost after dispatch", true);
  await expect(add({ migration: "slack" })).rejects.toThrow(/Connection lost/);
  const original = structuredClone(t.publish.mock.lastCall?.[0]);
  expect(original?.tags).toContainEqual(["migration", "slack"]);
  await vi.waitFor(() => expect(t.records()[0]?.signed).toEqual(original));
  t.restart();
  await t.ready();
  await expect(add()).rejects.toThrow(/different migration source/);
  expect(t.publish).toHaveBeenCalledOnce();
  t.setFail("rate-limited: quota exceeded; retry in 2s");
  await expect(add({ migration: "slack", retry: true })).rejects.toThrow(
    /^rate-limited:/,
  );
  t.setFail("");
  await add({ migration: "slack", retry: true });
  await add();
  expect(t.publish.mock.calls.map(([event]) => structuredClone(event))).toEqual(
    [original, original, original],
  );
});

it("stops a migration single retry when the member joins while recovery waits", async () => {
  const t = batchSetup();
  await t.ready();
  const person = keypair().pubkey;
  const add = (retry?: true) =>
    t.session.memberAdditions.add(t.id, person, {
      migration: "slack",
      ...(retry && { retry }),
    });
  t.onPublish(() => {
    throw new PublishRejected("Not sent");
  });
  await expect(add()).rejects.toThrow("Not sent");
  const [receipt] = t.records();
  const outbox = t.session.outbox;
  if (!receipt?.recovery || !outbox?.withRecovery)
    throw new Error("Expected a recoverable addition");

  const entered = gate();
  const releaseAdoption = gate();
  const releaseReplay = gate();
  const adoptionQueued = gate();
  const otherQueued = gate();
  const replayQueued = gate();
  const { recovery } = receipt;
  const holdAdoption = outbox.withRecovery(receipt.event.id, recovery, () => {
    entered.resolve();
    return releaseAdoption.promise;
  });
  const work = [holdAdoption];
  try {
    await entered.promise;
    t.onLockWait(adoptionQueued.resolve);
    t.onPublish(() => {});
    const retry = add(true);
    const outcome = expect(retry).rejects.toThrow(
      "Membership changed during retry. Try again.",
    );
    work.push(retry);
    void outcome.catch(() => {});
    await adoptionQueued.promise;
    // Queue a second window's lock between receipt adoption and publication.
    const other = t.openWindow().outbox;
    if (!other?.withRecovery)
      throw new Error("Expected recovery in both windows");
    t.onLockWait(otherQueued.resolve);
    work.push(
      other.withRecovery(
        receipt.event.id,
        recovery,
        () => releaseReplay.promise,
      ),
    );
    await otherQueued.promise;
    t.onLockWait(replayQueued.resolve);
    releaseAdoption.resolve();
    await replayQueued.promise;
    t.admit(person);
    await t.session.channelWrites.refreshMembership(t.id);
    releaseReplay.resolve();
    await outcome;
  } finally {
    releaseAdoption.resolve();
    releaseReplay.resolve();
    await Promise.allSettled(work);
  }
  expect(t.publish).toHaveBeenCalledOnce();
});

it("checks fresh migration recipients after reading the journal before publishing", async () => {
  const t = batchSetup();
  await t.ready();
  const first = keypair().pubkey;
  const second = keypair().pubkey;
  const entered = gate();
  const release = gate();
  t.onJournalRead(() => {
    // Pause the batch's receipt lookup after the initial pending singles read.
    t.onJournalRead(() => {
      entered.resolve();
      return release.promise;
    });
  });
  const add = () =>
    Promise.allSettled(
      [first, second].map((key) =>
        t.session.memberAdditions.add(t.id, key, { migration: "slack" }),
      ),
    );
  const initial = add();
  try {
    await entered.promise;
    t.admit(first);
    await t.session.channelWrites.refreshMembership(t.id);
  } finally {
    release.resolve();
    await initial;
  }
  expect(await initial).toEqual(
    [first, second].map(() => ({
      status: "rejected",
      reason: new Error("Membership changed before the addition. Try again."),
    })),
  );
  expect(t.publish).not.toHaveBeenCalled();
  await add();
  expect(
    t.published.map((event) => event.tags.filter(([tag]) => tag === "p")),
  ).toEqual([[["p", second]]]);
});

it("leaves a pending single addition to resume, never batching its person again", async () => {
  const t = batchSetup();
  await t.ready();
  const [earlier = "", fresh = "", other = ""] = people(3);
  const id = t.session.outbox?.send(
    {
      kind: 9000,
      content: "",
      tags: [
        ["h", t.id],
        ["p", earlier],
        ["role", "member"],
      ],
    },
    { key: `member-add:${t.id}:${earlier}`, value: "1" },
  );
  await vi.waitFor(() => expect(t.published).toHaveLength(1));
  await t.addAll([earlier, fresh, other]);
  // The earlier write landed, so it is confirmed rather than sent again.
  expect(t.published.map((event) => event.id)).toEqual([
    id,
    expect.any(String),
  ]);
  expect(t.published[1]?.tags.filter(([tag]) => tag === "p")).toEqual([
    ["p", fresh],
    ["p", other],
  ]);
  expect(t.records().filter((item) => !item.acknowledged)).toEqual([]);
});

it("reads the roster again before a later write, so it never names someone admitted meanwhile", async () => {
  const t = batchSetup();
  await t.ready();
  const [first = "", second = ""] = people(2);
  // Another owner admits the agent, at any role, while the people's write is held.
  t.onPublish(() => {
    t.onPublish(() => {});
    t.admit(t.agent.pubkey);
  });
  await t.addAll([first, second, t.agent.pubkey]);
  expect(t.published).toHaveLength(1);
  expect(
    t.published[0]?.tags.some(([, value]) => value === t.agent.pubkey),
  ).toBe(false);
  expect(t.session.memberAdditions.snapshot()).toEqual([]);
});

it("adds the rest one at a time when the roster can't be read again between writes", async () => {
  const t = batchSetup();
  await t.ready();
  const [first = "", second = ""] = people(2);
  // The first read precedes the people's write; the second, before the agent's, fails.
  t.failRosterRead(2);
  await t.addAll([first, second, t.agent.pubkey]);
  expect(
    t.published.map((event) =>
      event.tags.filter(([tag]) => tag === "p" || tag === "role"),
    ),
  ).toEqual([
    [
      ["p", first],
      ["p", second],
      ["role", "member"],
    ],
    [
      ["p", t.agent.pubkey],
      ["role", "bot"],
    ],
  ]);
  expect(t.members()).toContain(t.agent.pubkey);
  expect(t.session.memberAdditions.snapshot()).toEqual([]);
});

it("keeps a batch until everyone it names is in the roster or has their own addition", async () => {
  const t = batchSetup(false);
  await t.ready();
  const [first = "", second = "", third = ""] = people(3);
  // The relay adds only the first person; then no roster read succeeds, so
  // nobody else gets a receipt of their own.
  t.onPublish(() => {
    t.onPublish(() => {});
    t.rosterDown(true);
  });
  const failed = await Promise.allSettled([
    t.session.memberAdditions.add(t.id, first),
    t.session.memberAdditions.add(t.id, second),
    t.session.memberAdditions.add(t.id, third),
  ]);
  expect(failed.every((result) => result.status === "rejected")).toBe(true);
  expect(t.published).toHaveLength(1);
  // The saved batch, which a restart restores, is everyone's only record.
  const [batch] = t.records().filter((item) => !item.acknowledged);
  expect(batch?.recovery?.key).toMatch(/^member-add:batch:/);
  expect(batch?.event.id).toBe(t.published[0]?.id);
  t.rosterDown(false);
  await t.addAll([first, second, third]);
  expect(t.members()).toEqual(expect.arrayContaining([first, second, third]));
  expect(t.records().filter((item) => !item.acknowledged)).toEqual([]);
});

it("reads the roster again after a write that couldn't be sent", async () => {
  const t = batchSetup();
  await t.ready();
  const [first = "", second = ""] = people(2);
  const outbox = t.session.outbox;
  if (!outbox) throw new Error("Outbox unavailable");
  // Another owner admits the agent while the people's write fails to send.
  const send = vi.fn<typeof outbox.send>(() => {
    t.admit(t.agent.pubkey);
    throw new Error("Outbox storage is full");
  });
  const session = Object.create(t.session, {
    outbox: { value: Object.create(outbox, { send: { value: send } }) },
  }) as RelaySession;
  const added = await addChannelMembersAtOnce(
    session,
    t.id,
    [first, second, t.agent.pubkey],
    new Map(),
    new AbortController().signal,
  );
  // The roster read before the agent's write omits it, so nothing else is sent.
  expect(send).toHaveBeenCalledOnce();
  expect(added.size).toBe(0);
});

it("leaves out an agent whose Delete started", async () => {
  const t = batchSetup();
  await t.ready();
  const [first = "", second = "", deleting = ""] = people(3);
  const choices = t.session.agentChoices;
  const session = Object.create(t.session, {
    agentChoices: {
      value: {
        ...choices,
        snapshot: () => ({
          ...choices.snapshot(),
          identities: [{ pubkey: deleting, name: "Gone", deleting: true }],
        }),
      },
    },
  }) as RelaySession;
  await addChannelMembersAtOnce(
    session,
    t.id,
    [first, second, deleting],
    new Map(),
    new AbortController().signal,
  );
  expect(
    t.published.map((event) =>
      event.tags.flatMap(([tag, value]) => (tag === "p" ? [value] : [])),
    ),
  ).toEqual([[first, second]]);
});

it("leaves out someone archived while the roster is read", async () => {
  const t = batchSetup();
  await t.ready();
  const [first = "", second = "", archived = ""] = people(3);
  let hidden: readonly string[] = [];
  const channelWrites = t.session.channelWrites;
  const session = Object.create(t.session, {
    archives: {
      value: { ...t.session.archives, snapshot: () => ({ archived: hidden }) },
    },
    channelWrites: {
      value: Object.create(channelWrites, {
        refreshMembership: {
          value: async (id: string) => {
            const roster = await channelWrites.refreshMembership(id);
            hidden = [archived];
            return roster;
          },
        },
      }),
    },
  }) as RelaySession;
  await addChannelMembersAtOnce(
    session,
    t.id,
    [first, second, archived],
    new Map(),
    new AbortController().signal,
  );
  expect(
    t.published.map((event) =>
      event.tags.flatMap(([tag, value]) => (tag === "p" ? [value] : [])),
    ),
  ).toEqual([[first, second]]);
});

it("keeps invitation and Solo sharing viewer gates independent of unloaded peers", () => {
  const session = { viewer: "viewer", outbox: { supports: () => true } };
  const channel = {
    id: "channel",
    name: "Updates",
    channelType: "stream" as const,
    viewerMembership: { pubkey: "viewer", joined: true },
  };
  expect(canAddMembers(session, channel)).toBe(true);
  expect(canAddMembers(session, { ...channel, viewerRole: "guest" })).toBe(
    false,
  );
  expect(canAddMembers(session, { ...channel, archived: true })).toBe(false);
  expect(
    canAddMembers(session, {
      ...channel,
      members: ["viewer"],
      viewerMembership: { pubkey: "viewer", joined: false },
    }),
  ).toBe(false);
  const soloSession = setup("solo").session;
  assert(soloSession.viewer);
  const solo = {
    ...channel,
    channelType: "solo" as const,
    viewerMembership: { pubkey: soloSession.viewer, joined: true },
  };
  expect(canShareSoloChat(soloSession, solo)).toBe(true);
  expect(canShareSoloChat(soloSession, { ...solo, cached: true })).toBe(false);
  expect(
    canShareSoloChat(soloSession, {
      ...solo,
      viewerRole: "guest",
      readOnly: true,
    }),
  ).toBe(false);
});

it.each([
  ["legacy roster", { members: ["viewer", "peer"] }, true],
  [
    "joined without a roster cannot exclude the moderation DM",
    { viewerMembership: { pubkey: "viewer", joined: true } },
    false,
  ],
  [
    "joined with peer evidence but no viewer roster entry",
    { members: ["peer"], viewerMembership: { pubkey: "viewer", joined: true } },
    true,
  ],
  [
    "moderation DM",
    {
      members: ["viewer", "relay"],
      viewerMembership: { pubkey: "viewer", joined: true },
    },
    false,
  ],
  [
    "denied with retained peers",
    {
      members: ["viewer", "peer"],
      viewerMembership: { pubkey: "viewer", joined: false },
    },
    false,
  ],
])(
  "uses viewer authority for DM additions: %s",
  (_membership, evidence, expected) => {
    const session = {
      viewer: "viewer",
      relayAuthor: "relay",
      directMessages: { available: true },
    };
    expect(
      canAddToDirectMessage(session, {
        id: "dm",
        name: "Direct message",
        channelType: "dm",
        ...evidence,
      }),
    ).toBe(expected);
  },
);
