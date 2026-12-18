import { test, expect } from "./source-fixture.mjs";

const endpoint = "/agent-post-test";
const community = "https://release.example";

async function openDelivery(
  page,
  sourceOrigin,
  {
    seedHistory = true,
    privateChannel = false,
    communityOrigin = community,
    transientAddressFailure = false,
    cachedStartup = false,
  } = {},
) {
  await page.goto(`${sourceOrigin}/message-delivery-test`);
  return page.evaluate(
    async ({
      endpoint,
      seedHistory,
      privateChannel,
      communityOrigin,
      transientAddressFailure,
      cachedStartup,
    }) => {
      const { eventDto } = await import("/src/features/relay/events.ts");
      const { httpReadError } = await import("/src/features/relay/errors.ts");
      const { createRelaySession } = await import(
        "/src/features/relay/session.ts"
      );
      const { relayPartition } = await import(
        "/src/features/relay/partition.ts"
      );
      const { createHeadPersistence } = await import(
        "/src/features/relay/persistence.ts"
      );
      const { cachedRoster, keypair, metadata, signed } = await import(
        "/src/features/relay/testing.ts"
      );
      const { AgentMessageOutbox, messageQueues, readAgentMessageReceipt } =
        await import("/src/features/agents/message-delivery.ts");
      const { nativeToolClient } = await import(
        "/src/features/agents/tool-operation.ts"
      );
      const { callSessionTool } = await import(
        "/src/buzz-mcp/session-tools.ts"
      );
      const saved = localStorage.getItem("message-fixture-identities");
      const identities = saved
        ? JSON.parse(saved).map(({ pubkey, secret }) => ({
            pubkey,
            secret: new Uint8Array(secret),
          }))
        : Array.from({ length: 4 }, () => keypair());
      localStorage.setItem(
        "message-fixture-identities",
        JSON.stringify(
          identities.map(({ pubkey, secret }) => ({
            pubkey,
            secret: [...secret],
          })),
        ),
      );
      const [viewer, caller, relay, recipient] = identities;
      const channel = "10000000-0000-4000-8000-000000000001";
      const otherChannel = "10000000-0000-4000-8000-000000000002";
      const op = {
        partition: relayPartition(communityOrigin, viewer.pubkey),
        plugin: "release-status",
        caller: caller.pubkey,
      };
      const root = signed(viewer, {
        kind: 40002,
        content: "Topic",
        created_at: 1700000000,
        tags: [["h", channel]],
      });
      const parent = signed(viewer, {
        kind: 9,
        content: "Discussion",
        created_at: 1700000001,
        tags: [
          ["h", channel],
          ["e", root.id, "", "reply"],
        ],
      });
      const wrongChannel = signed(viewer, {
        kind: 40002,
        content: "Other channel",
        created_at: 1700000000,
        tags: [["h", otherChannel]],
      });
      const otherParent = signed(viewer, {
        kind: 9,
        content: "Other thread",
        created_at: 1700000001,
        tags: [
          ["h", channel],
          ["e", wrongChannel.id, "", "reply"],
        ],
      });
      const roster = (
        role,
        version,
        viewerPresent = true,
        channelId = channel,
      ) =>
        signed(relay, {
          kind: 39002,
          content: "",
          created_at: 1700000000 + version,
          tags: [
            ["d", channelId],
            ...(viewerPresent ? [["p", viewer.pubkey, "", "owner"]] : []),
            ["p", caller.pubkey, "", role],
          ],
        });
      const summary = metadata(relay, channel, "Release", 1700000000, [
        [privateChannel ? "private" : "public"],
        ["t", "forum"],
      ]);
      let receive;
      let deny;
      let queryCount = 0;
      let addressReads = 0;
      let addressResponse;
      let releaseAddress;
      let observed;
      let receiptReadUnavailable = false;
      let preparation;
      let prepared = false;
      let resumeDispatch;
      const discovery = { 39000: summary, 39002: roster("bot", 0) };
      const backgroundIds = new Set();
      let backgroundReads;
      let releaseDiscovery;
      const discoveryResponse = cachedStartup
        ? new Promise((resolve) => {
            releaseDiscovery = resolve;
          })
        : undefined;
      function readFixture(filter) {
        if (filter.ids) {
          if (receiptReadUnavailable)
            throw new Error("Exact message lookup unavailable");
          return filter.consistency === "strong" &&
            observed &&
            filter.ids.includes(observed.id)
            ? [observed]
            : [];
        }
        return (filter.kinds ?? [])
          .map((kind) => discovery[kind])
          .filter(Boolean);
      }
      const transport = {
        scope: communityOrigin,
        viewer: viewer.pubkey,
        relayAuthor: relay.pubkey,
        async query(filters) {
          queryCount++;
          if (
            filters.some(({ ids }) => ids?.some((id) => backgroundIds.has(id)))
          ) {
            await new Promise((resolve) => setTimeout(resolve, 6_000));
            return [];
          }
          const address = filters.find(
            (filter) => filter.ids?.length && filter.kinds?.includes(40002),
          );
          if (address) {
            addressReads++;
            if (transientAddressFailure && addressReads === 1)
              throw httpReadError(503);
            await addressResponse;
            return [root, parent, otherParent]
              .filter(({ id }) => address.ids.includes(id))
              .map(eventDto);
          }
          if (
            filters.some(({ kinds }) =>
              kinds?.some((kind) => kind === 39000 || kind === 39002),
            )
          )
            await discoveryResponse;
          return [...new Set(filters.flatMap(readFixture))];
        },
        media() {},
        subscribe(callbacks) {
          receive = callbacks.receive;
          deny = callbacks.denied;
          return { update() {}, prioritize() {}, retry() {}, dispose() {} };
        },
      };
      const app = createRelaySession(
        transport,
        cachedStartup
          ? {
              prepared: true,
              persistence: {
                ...createHeadPersistence(viewer.pubkey, communityOrigin),
                roster: cachedRoster(relay.pubkey, Object.values(discovery)),
              },
            }
          : undefined,
      );
      const { session } = app;
      if (cachedStartup) await app.restore();
      session.channels.ensureList();
      if (session.channels.list().status !== "ready") {
        await new Promise((resolve) => {
          const stop = session.channels.subscribeList(() => {
            if (session.channels.list().status === "ready") {
              stop();
              resolve();
            }
          });
        });
      }
      if (seedHistory) receive([root, parent, otherParent].map(eventDto));
      const makeDelivery = () =>
        new AgentMessageOutbox({
          access: (_, route) =>
            session.agentMessageAccess(caller.pubkey, route),
          address: (_, route) => session.agentMessageAddress(route),
          recoverAddress: (_, route, signal) =>
            session.recoverAgentMessageAddress(route, signal),
          sign: async (_, template) =>
            eventDto(
              signed(caller, {
                ...template,
                created_at: Math.floor(Date.now() / 1000),
              }),
            ),
          confirmed: (_, event) => readAgentMessageReceipt(session, event),
          post: async (_, event, canDispatch) => {
            if (preparation) {
              prepared = true;
              await preparation;
            }
            if (!canDispatch()) return "retry";
            const response = await fetch(endpoint, {
              method: "POST",
              body: JSON.stringify(event),
            });
            return response.json();
          },
        });
      let delivery = makeDelivery();
      const client = {
        key: caller.pubkey,
        pubkey: caller.pubkey,
        owner: viewer.pubkey,
      };
      const lifetime = new AbortController();
      nativeToolClient(client, { signal: lifetime.signal, check() {} });
      const tool = {
        name: "release_post",
        async call(authenticated, _context, args) {
          return authenticated.queueMessage(args);
        },
      };
      messageQueues.set(tool, (_, _channel, input, check) =>
        delivery.queue(op, input, check),
      );
      const route = {
        channel,
        root: root.id,
        replyTo: parent.id,
        text: "Release is ready",
      };
      const wake = { channel, root: parent.id, text: "Read the release post" };
      let wakes = 0;
      globalThis.deliveryTest = {
        registrationKey: [op.partition, route],
        occupyBackgroundReader: () => {
          const ids = Array.from({ length: 8 }, (_, index) =>
            String(index).padStart(64, "0"),
          );
          for (const id of ids) backgroundIds.add(id);
          backgroundReads = Promise.allSettled(
            ids.map((id) =>
              session.readRemote([{ ids: [id], limit: 1 }], {
                priority: "background",
              }),
            ),
          );
        },
        finishedBackgroundReads: () => backgroundReads,
        confirmPreviewAfterDenial: async () => {
          deny(channel, "restricted: not a channel member");
          delete discovery[39002];
          await session.channels.resolve([channel], { viewerLookup: true });
          return session.channels.describe(channel);
        },
        localAccess: () => session.agentMessageAccess(caller.pubkey, route),
        releaseDiscovery: () => releaseDiscovery(),
        addOtherChannel: () => {
          receive([
            metadata(relay, otherChannel, "Builds", 1700000000, [
              ["private"],
              ["t", "forum"],
            ]),
            roster("bot", 0, true, otherChannel),
          ]);
          return otherChannel;
        },
        register: (extra = {}) =>
          session.registerMessageAddress({
            channel,
            root: root.id,
            replyTo: parent.id,
            ...extra,
          }),
        localAddress: () => session.agentMessageAddress(route),
        queue: (operationId, extra = {}) =>
          callSessionTool(
            client,
            { channel },
            tool.name,
            { operationId, ...route, ...extra },
            [tool],
          ),
        status: (id) => delivery.status(op, id),
        otherStatus: (id) =>
          delivery.status({ ...op, plugin: "build-alerts" }, id),
        drain: () => delivery.drain(op.partition, lifetime.signal),
        revoke: () => receive([roster("guest", 1)]),
        revokeViewer: (version = 1) => receive([roster("bot", version, false)]),
        revokeOtherViewer: () =>
          receive([roster("bot", 1, false, otherChannel)]),
        otherAccess: () =>
          session.agentMessageAccess(caller.pubkey, {
            channel: otherChannel,
            root: wrongChannel.id,
          }),
        restoreViewer: () => receive([roster("bot", 2)]),
        observeOnRead: (event) => {
          observed = event;
        },
        setReceiptReadUnavailable: (unavailable) => {
          receiptReadUnavailable = unavailable;
        },
        holdDispatch: () => {
          preparation = new Promise((resolve) => {
            resumeDispatch = resolve;
          });
        },
        prepared: () => prepared,
        resumeDispatch: () => resumeDispatch(),
        queryCount: () => queryCount,
        addressReads: () => addressReads,
        holdAddress: () => {
          addressResponse = new Promise((resolve) => {
            releaseAddress = resolve;
          });
        },
        releaseAddress: () => releaseAddress(),
        wake: (id, status, crash = false) =>
          delivery.wake(op, id, {
            recipient: recipient.pubkey,
            wake,
            async run() {
              if (status !== "pending") wakes++;
              if (crash) throw new Error("Wake result lost");
              return { status };
            },
            check() {},
          }),
        wakes: () => wakes,
        restart: () => {
          delivery = makeDelivery();
        },
      };
      return {
        viewer: viewer.pubkey,
        caller: caller.pubkey,
        recipient: recipient.pubkey,
        channel,
        root: root.id,
        parent: parent.id,
        wrongChannel: wrongChannel.id,
        otherParent: otherParent.id,
      };
    },
    {
      endpoint,
      seedHistory,
      privateChannel,
      communityOrigin,
      transientAddressFailure,
      cachedStartup,
    },
  );
}

test.beforeEach(async ({ context, sourceOrigin }) => {
  await context.route(`${sourceOrigin}/message-delivery-test`, (route) =>
    route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
  );
});

test("community removal clears queued posts before the profile reopens", async ({
  page,
  context,
  sourceOrigin,
}) => {
  const posts = [];
  await context.route(`${sourceOrigin}${endpoint}`, (route) => {
    posts.push(route.request().postDataJSON().content);
    return route.fulfill({ json: "confirmed" });
  });
  const { viewer } = await openDelivery(page, sourceOrigin);
  await page.evaluate(() => globalThis.deliveryTest.queue("removed"));
  const otherCommunity = "https://kept.example";
  const other = await context.newPage();
  await openDelivery(other, sourceOrigin, { communityOrigin: otherCommunity });
  await other.evaluate(() =>
    globalThis.deliveryTest.queue("kept", { text: "Keep this post" }),
  );
  await page.close();

  const removal = await context.newPage();
  await removal.goto(`${sourceOrigin}/message-delivery-test`);
  const failures = await removal.evaluate(
    async ({ community, viewer }) => {
      const { purgeCommunityDeviceState } = await import(
        "/src/features/communities/device-state.ts"
      );
      return purgeCommunityDeviceState(community, viewer);
    },
    { community, viewer },
  );
  expect(failures).toEqual([]);
  await removal.close();

  const restored = await context.newPage();
  await openDelivery(restored, sourceOrigin);
  const receipt = await restored.evaluate(async () => {
    await globalThis.deliveryTest.drain();
    return globalThis.deliveryTest.status("removed");
  });
  expect(receipt).toEqual({ operationId: "removed", status: "unknown" });
  expect(posts).toEqual([]);
  await other.evaluate(() => globalThis.deliveryTest.drain());
  expect(posts).toEqual(["Keep this post"]);
});

test("backs off after rate limiting and confirms a lost acknowledgement by exact ID", async ({
  page,
  context,
  sourceOrigin,
}) => {
  const attempts = [];
  const replies = ["retry", "unknown", "unknown", "refused"];
  const start = Date.now();
  await page.clock.setFixedTime(start);
  await context.route(`${sourceOrigin}${endpoint}`, (route) => {
    attempts.push(route.request().postDataJSON());
    return route.fulfill({ json: replies[attempts.length - 1] });
  });
  const { recipient } = await openDelivery(page, sourceOrigin);
  await page.evaluate(async (wake) => {
    await globalThis.deliveryTest.queue("retry", { wake });
    await globalThis.deliveryTest.drain();
    await globalThis.deliveryTest.drain();
  }, recipient);
  expect(attempts).toHaveLength(1);
  await page.clock.setFixedTime(start + 5_000);
  await page.evaluate(() => globalThis.deliveryTest.drain());
  expect(attempts).toEqual([attempts[0], attempts[0]]);
  await expect(
    page.evaluate(() => globalThis.deliveryTest.status("retry")),
  ).resolves.toMatchObject({
    status: "queued",
    eventId: attempts[0].id,
    wakeStatus: "pending",
  });

  await openDelivery(page, sourceOrigin);
  const expiredAt = start + 16 * 60_000;
  await page.clock.setFixedTime(expiredAt);
  const deferred = await page.evaluate(async () => {
    globalThis.deliveryTest.setReceiptReadUnavailable(true);
    await globalThis.deliveryTest.drain();
    return globalThis.deliveryTest.status("retry");
  });
  expect(deferred).toMatchObject({
    status: "queued",
    eventId: attempts[0].id,
    wakeStatus: "pending",
  });
  expect(attempts).toHaveLength(2);

  await page.clock.setFixedTime(expiredAt + 20_000);
  const receipt = await page.evaluate(async (event) => {
    globalThis.deliveryTest.setReceiptReadUnavailable(false);
    globalThis.deliveryTest.observeOnRead(event);
    await globalThis.deliveryTest.drain();
    return globalThis.deliveryTest.status("retry");
  }, attempts[0]);
  expect(receipt).toMatchObject({
    status: "confirmed",
    eventId: attempts[0].id,
    wakeStatus: "pending",
  });
  expect(attempts).toHaveLength(2);

  await page.evaluate(async (wake) => {
    await globalThis.deliveryTest.queue("terminal", { wake });
    await globalThis.deliveryTest.drain();
  }, recipient);
  await page.clock.setFixedTime(expiredAt + 25_000);
  const terminal = await page.evaluate(async () => {
    await globalThis.deliveryTest.drain();
    return globalThis.deliveryTest.status("terminal");
  });
  expect(terminal).toMatchObject({
    status: "unknown",
    eventId: attempts[2].id,
    wakeStatus: "dropped",
  });
  expect(attempts[3]).toEqual(attempts[2]);
});

test("drops queued posts when the viewer loses private access during preparation", async ({
  page,
  context,
  sourceOrigin,
}) => {
  let posts = 0;
  await context.route(`${sourceOrigin}${endpoint}`, (route) => {
    posts++;
    return route.fulfill({ json: "confirmed" });
  });
  await openDelivery(page, sourceOrigin, { privateChannel: true });
  await page.evaluate(async () => {
    const host = globalThis.deliveryTest;
    await host.queue("preparing");
    await host.queue("waiting");
    host.holdDispatch();
    void host.drain();
  });
  await expect
    .poll(() => page.evaluate(() => globalThis.deliveryTest.prepared()))
    .toBe(true);
  await page.evaluate(() => {
    globalThis.deliveryTest.revokeViewer();
    globalThis.deliveryTest.resumeDispatch();
  });
  const status = (id) =>
    page.evaluate((id) => globalThis.deliveryTest.status(id), id);
  await expect
    .poll(async () => (await status("waiting")).status)
    .toBe("refused");
  await expect(status("preparing")).resolves.toMatchObject({
    status: "refused",
  });
  await page.evaluate(async () => {
    globalThis.deliveryTest.restoreViewer();
    await globalThis.deliveryTest.drain();
  });
  expect(posts).toBe(0);
});

test("admits at most one partition budget under concurrent submissions", async ({
  page,
  context,
  sourceOrigin,
}) => {
  let posts = 0;
  await context.route(`${sourceOrigin}${endpoint}`, (route) => {
    posts++;
    return route.fulfill({ json: "confirmed" });
  });
  await openDelivery(page, sourceOrigin);
  const entries = await page.evaluate(async () => {
    const host = globalThis.deliveryTest;
    const outcomes = await Promise.allSettled(
      Array.from({ length: 65 }, (_, index) => host.queue(`post-${index}`)),
    );
    await host.drain();
    return outcomes.map((outcome) =>
      outcome.status === "fulfilled"
        ? outcome.value.status
        : outcome.reason.message,
    );
  });
  expect(entries.filter((status) => status === "queued")).toHaveLength(64);
  expect(entries).toContain("The caller-signed message queue is full");
  expect(posts).toBe(4);
});

test("commits while the relay is held and replays the same caller-signed post after reload", async ({
  page,
  context,
  sourceOrigin,
}) => {
  const attempts = [];
  let accept = false;
  let releaseHeld;
  const held = new Promise((resolve) => {
    releaseHeld = resolve;
  });
  const signedEvents = new Set();
  await context.route(`${sourceOrigin}${endpoint}`, async (route) => {
    const event = route.request().postDataJSON();
    attempts.push(event);
    signedEvents.add(event.id);
    if (accept) await route.fulfill({ json: "confirmed" });
    else {
      await held;
      await route.abort().catch(() => {});
    }
  });
  try {
    const keys = await openDelivery(page, sourceOrigin);
    const before = await page.evaluate(() =>
      globalThis.deliveryTest.queryCount(),
    );
    await expect(
      page.evaluate(
        (agent) => globalThis.deliveryTest.queue("post", { wake: agent }),
        keys.recipient,
      ),
    ).resolves.toEqual({
      operationId: "post",
      status: "queued",
      wakeStatus: "pending",
    });
    expect(
      await page.evaluate(() => globalThis.deliveryTest.queryCount()),
    ).toBe(before);
    expect(attempts).toHaveLength(0);
    await page.evaluate(() => {
      void globalThis.deliveryTest.drain();
    });
    await expect.poll(() => attempts.length).toBe(1);
    await expect(
      page.evaluate(() => globalThis.deliveryTest.wake("post", "delivered")),
    ).resolves.toEqual({ status: "pending" });

    // The relay saw the event. The first window never gets its answer.
    await page.close();
    releaseHeld();
    accept = true;
    const restored = await context.newPage();
    await openDelivery(restored, sourceOrigin, { seedHistory: false });
    await expect(
      restored.evaluate(() => globalThis.deliveryTest.status("post")),
    ).resolves.toEqual({
      operationId: "post",
      status: "queued",
      eventId: attempts[0].id,
      wakeStatus: "pending",
    });
    await restored.evaluate(() => globalThis.deliveryTest.drain());
    expect(attempts).toHaveLength(2);
    expect(signedEvents.size).toBe(1);
    expect(attempts[1]).toEqual(attempts[0]);
    expect(attempts[0]).toMatchObject({
      kind: 9,
      pubkey: keys.caller,
      tags: expect.arrayContaining([
        ["h", keys.channel],
        ["e", keys.root, "", "root"],
        ["e", keys.parent, "", "reply"],
      ]),
    });
    await expect(
      restored.evaluate(() => globalThis.deliveryTest.status("post")),
    ).resolves.toEqual({
      operationId: "post",
      status: "confirmed",
      eventId: attempts[0].id,
      wakeStatus: "pending",
    });
    await expect(
      restored.evaluate(() => globalThis.deliveryTest.wake("post", "pending")),
    ).resolves.toEqual({ status: "pending" });
    const contender = await context.newPage();
    await openDelivery(contender, sourceOrigin, { seedHistory: false });
    await expect(
      contender.evaluate(() => globalThis.deliveryTest.status("post")),
    ).resolves.toMatchObject({ status: "confirmed", wakeStatus: "pending" });
    const windows = [restored, contender];
    const outcomes = await Promise.all(
      windows.map((tab) =>
        tab.evaluate(() => globalThis.deliveryTest.wake("post", "delivered")),
      ),
    );
    expect(outcomes).toContainEqual({ status: "delivered" });
    expect(
      await restored.evaluate(() => globalThis.deliveryTest.status("post")),
    ).toMatchObject({ status: "confirmed", wakeStatus: "delivered" });
    const wakes = await Promise.all(
      windows.map((tab) => tab.evaluate(() => globalThis.deliveryTest.wakes())),
    );
    expect(wakes.sort()).toEqual([0, 1]);
    expect(attempts).toHaveLength(2);
  } finally {
    releaseHeld();
  }
});

test("registers an exact address before sending and uses it after a cold restart", async ({
  page,
  context,
  sourceOrigin,
}) => {
  const posts = [];
  await context.route(`${sourceOrigin}${endpoint}`, (request) => {
    posts.push(request.request().postDataJSON());
    return request.fulfill({ json: "confirmed" });
  });
  const { root, parent, recipient, otherParent } = await openDelivery(
    page,
    sourceOrigin,
    { privateChannel: true },
  );
  const bound = await page.evaluate(
    async ({ otherParent, parent }) => {
      const host = globalThis.deliveryTest;
      const anotherChannel = host.addOtherChannel();
      return {
        malformed: await host.register({ root: "invalid" }),
        mismatch: await host.register({ replyTo: otherParent }),
        wrongRoot: await host.register({ root: parent, replyTo: undefined }),
        wrongChannel: await host.register({ channel: anotherChannel }),
        exact: await host.register(),
        reads: host.addressReads(),
      };
    },
    { otherParent, parent },
  );
  expect(bound).toEqual({
    malformed: "unavailable",
    mismatch: "unavailable",
    wrongRoot: "unavailable",
    wrongChannel: "unavailable",
    exact: "registered",
    reads: 0,
  });

  await openDelivery(page, sourceOrigin, {
    seedHistory: false,
    privateChannel: true,
  });
  const delivered = await page.evaluate(async (wake) => {
    const host = globalThis.deliveryTest;
    host.holdAddress();
    const local = host.localAddress();
    const queued = await host.queue("registered", { wake });
    if (queued.waitingForAddress) return { local, queued };
    await host.drain();
    await host.wake("registered", "delivered");
    return {
      local,
      queued,
      status: await host.status("registered"),
      reads: host.addressReads(),
      wakes: host.wakes(),
    };
  }, recipient);
  expect(delivered).toMatchObject({
    local: "missing",
    queued: { status: "queued" },
    status: { status: "confirmed", wakeStatus: "delivered" },
    reads: 0,
    wakes: 1,
  });
  expect(delivered.queued.waitingForAddress).toBeUndefined();
  expect(posts[0].tags).toEqual(
    expect.arrayContaining([
      ["e", root, "", "root"],
      ["e", parent, "", "reply"],
    ]),
  );

  const revoked = await page.evaluate(async (wake) => {
    const host = globalThis.deliveryTest;
    await host.queue("revoked", { wake });
    host.revoke();
    await host.drain();
    host.revokeViewer(2);
    return {
      status: await host.status("revoked"),
      registration: await host.register(),
      reads: host.addressReads(),
      wakes: host.wakes(),
    };
  }, recipient);
  expect(revoked).toMatchObject({
    status: { status: "refused", wakeStatus: "dropped" },
    registration: "unavailable",
    reads: 0,
    wakes: 1,
  });
  expect(posts).toHaveLength(1);
});

test("resumes cold registration after channel confirmation and a temporary relay failure", async ({
  page,
  context,
  sourceOrigin,
}) => {
  const posts = [];
  await context.route(`${sourceOrigin}${endpoint}`, (request) => {
    posts.push(request.request().postDataJSON());
    return request.fulfill({ json: "confirmed" });
  });
  const options = { seedHistory: false };
  await openDelivery(page, sourceOrigin, options);
  const pending = await page.evaluate(async () => {
    const host = globalThis.deliveryTest;
    host.holdAddress();
    return host.register();
  });
  expect(pending).toBe("needs-recovery");
  await expect
    .poll(() => page.evaluate(() => globalThis.deliveryTest.addressReads()))
    .toBe(1);
  expect(posts).toHaveLength(0);

  await openDelivery(page, sourceOrigin, {
    ...options,
    transientAddressFailure: true,
    cachedStartup: true,
  });
  expect(
    await page.evaluate(() => ({
      access: globalThis.deliveryTest.localAccess(),
      reads: globalThis.deliveryTest.addressReads(),
    })),
  ).toEqual({ access: "unknown", reads: 0 });
  await page.evaluate(() => {
    const host = globalThis.deliveryTest;
    host.holdAddress();
    host.releaseDiscovery();
  });
  await expect
    .poll(() => page.evaluate(() => globalThis.deliveryTest.addressReads()))
    .toBe(2);
  const accessAfterRevocation = await page.evaluate(() => {
    const host = globalThis.deliveryTest;
    host.addOtherChannel();
    const before = host.otherAccess();
    host.revokeOtherViewer();
    host.releaseAddress();
    return { before, after: host.otherAccess(), target: host.localAccess() };
  });
  expect(accessAfterRevocation).toEqual({
    before: "allowed",
    after: "denied",
    target: "allowed",
  });
  await expect
    .poll(() => page.evaluate(() => globalThis.deliveryTest.addressReads()))
    .toBe(3);
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const { messageJournal } = await import(
          "/src/features/agents/message-delivery-storage.ts"
        );
        return messageJournal().hasAddress(
          ...globalThis.deliveryTest.registrationKey,
        );
      }),
    )
    .toBe(true);
  const sent = await page.evaluate(async () => {
    const host = globalThis.deliveryTest;
    const receipt = await host.queue("registered-after-restart");
    await host.drain();
    return { receipt, reads: host.addressReads() };
  });
  expect(sent).toEqual({
    receipt: { operationId: "registered-after-restart", status: "queued" },
    reads: 3,
  });
  expect(posts).toHaveLength(1);
});

test("keeps a pending registration while its lookup waits for a background read slot", async ({
  page,
  sourceOrigin,
}) => {
  await openDelivery(page, sourceOrigin, { seedHistory: false });
  expect(
    await page.evaluate(async () => {
      const host = globalThis.deliveryTest;
      host.occupyBackgroundReader();
      return host.register();
    }),
  ).toBe("needs-recovery");
  const reads = await page.evaluate(() =>
    globalThis.deliveryTest.finishedBackgroundReads(),
  );
  expect(reads.map(({ status }) => status)).toEqual(Array(8).fill("fulfilled"));
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const { messageJournal } = await import(
          "/src/features/agents/message-delivery-storage.ts"
        );
        return messageJournal().hasAddress(
          ...globalThis.deliveryTest.registrationKey,
        );
      }),
    )
    .toBe(true);
  expect(
    await page.evaluate(async () => {
      const host = globalThis.deliveryTest;
      return {
        receipt: await host.queue("registered-after-reader-pressure"),
        reads: host.addressReads(),
      };
    }),
  ).toEqual({
    receipt: {
      operationId: "registered-after-reader-pressure",
      status: "queued",
    },
    reads: 1,
  });
});

test("rejects address registration after a revoked channel becomes a public preview", async ({
  page,
  sourceOrigin,
}) => {
  await openDelivery(page, sourceOrigin, { seedHistory: false });
  const result = await page.evaluate(async () => {
    const host = globalThis.deliveryTest;
    return {
      preview: await host.confirmPreviewAfterDenial(),
      registration: await host.register(),
      reads: host.addressReads(),
    };
  });
  expect(result).toMatchObject({
    preview: { state: "found", joined: false },
    registration: "unavailable",
    reads: 0,
  });
});

test("resolves a cold address after restart and keeps it for later sends", async ({
  page,
  context,
  sourceOrigin,
}) => {
  const posts = [];
  await context.route(`${sourceOrigin}${endpoint}`, (request) => {
    posts.push(request.request().postDataJSON());
    return request.fulfill({ json: "confirmed" });
  });
  const options = { seedHistory: false };
  const { root, parent, recipient, wrongChannel, otherParent } =
    await openDelivery(page, sourceOrigin, options);
  const queued = await page.evaluate(async (wake) => {
    const host = globalThis.deliveryTest;
    host.holdAddress();
    const before = host.queryCount();
    const receipt = await host.queue("cold", { wake });
    return { receipt, reads: host.queryCount() - before };
  }, recipient);
  expect(queued).toEqual({
    receipt: {
      operationId: "cold",
      status: "queued",
      waitingForAddress: true,
      wakeStatus: "pending",
    },
    reads: 0,
  });
  await page.evaluate(() => {
    void globalThis.deliveryTest.drain();
  });
  await expect
    .poll(() => page.evaluate(() => globalThis.deliveryTest.addressReads()))
    .toBe(1);
  expect(posts).toEqual([]);

  await openDelivery(page, sourceOrigin, options);
  const delivered = await page.evaluate(async () => {
    const host = globalThis.deliveryTest;
    const saved = await host.status("cold");
    await host.drain();
    await host.drain();
    const completed = await host.status("cold");
    await host.wake("cold", "delivered");
    await host.wake("cold", "delivered");
    return {
      saved,
      completed,
      wakes: host.wakes(),
      reads: host.addressReads(),
    };
  });
  expect(delivered).toEqual({
    saved: queued.receipt,
    completed: {
      operationId: "cold",
      status: "confirmed",
      eventId: expect.any(String),
      wakeStatus: "pending",
    },
    wakes: 1,
    reads: 1,
  });
  expect(posts).toHaveLength(1);
  expect(posts[0].tags).toEqual(
    expect.arrayContaining([
      ["e", root, "", "root"],
      ["e", parent, "", "reply"],
    ]),
  );

  await openDelivery(page, sourceOrigin, options);
  const rejected = await page.evaluate(
    async ({ wrongChannel, otherParent, recipient }) => {
      const host = globalThis.deliveryTest;
      await host.queue("wrong-channel", {
        root: wrongChannel,
        replyTo: undefined,
        wake: recipient,
      });
      await host.queue("mismatched-parent", {
        replyTo: otherParent,
        wake: recipient,
      });
      await host.drain();
      const queued = await host.queue("before-revocation", { wake: recipient });
      host.revoke();
      await host.drain();
      return {
        queued,
        wrong: await host.status("wrong-channel"),
        mismatch: await host.status("mismatched-parent"),
        revoked: await host.status("before-revocation"),
        wakes: host.wakes(),
      };
    },
    { wrongChannel, otherParent, recipient },
  );
  expect(rejected).toMatchObject({
    queued: { status: "queued", wakeStatus: "pending" },
    wrong: { status: "refused", wakeStatus: "dropped" },
    mismatch: { status: "refused", wakeStatus: "dropped" },
    revoked: { status: "refused", wakeStatus: "dropped" },
    wakes: 0,
  });
  expect(rejected.queued.waitingForAddress).toBeUndefined();
  expect(posts).toHaveLength(1);
});

test("keeps immutable intent, checks applied caller access and keeps uncertain wakes claimed", async ({
  page,
  context,
  sourceOrigin,
}) => {
  let posts = 0;
  await context.route(`${sourceOrigin}${endpoint}`, (route) => {
    posts++;
    return route.fulfill({ json: "confirmed" });
  });
  const { recipient } = await openDelivery(page, sourceOrigin);
  const effects = await page.evaluate(async (agent) => {
    const host = globalThis.deliveryTest;
    const refusal = (run) => run().catch((error) => error.message);
    await host.queue("act", { wake: agent });
    const duplicate = await host.queue("act", { wake: agent });
    const changed = await refusal(() =>
      host.queue("act", { wake: agent, text: "changed" }),
    );
    const isolated = await host.otherStatus("act");
    await host.queue("post-only");
    await host.drain();
    const postOnly = await host.status("post-only");
    const noWake = await refusal(() => host.wake("post-only", "delivered"));
    const crash = await host.wake("act", "delivered", true);
    host.restart();
    const recovered = await host.status("act");
    const retry = await host.wake("act", "delivered");
    await host.queue("revoked");
    host.revoke();
    await host.drain();
    const revoked = await host.status("revoked");
    const denied = await refusal(() => host.queue("new"));
    return {
      duplicate,
      changed,
      isolated,
      postOnly,
      noWake,
      crash,
      recovered,
      retry,
      revoked,
      denied,
      wakes: host.wakes(),
    };
  }, recipient);
  expect(effects).toMatchObject({
    duplicate: { status: "queued", wakeStatus: "pending" },
    changed: "Message operation ID already has a different intent",
    isolated: { status: "unknown" },
    postOnly: { status: "confirmed" },
    noWake: "Wake does not match the queued message",
    crash: { status: "unknown" },
    recovered: { status: "confirmed", wakeStatus: "unknown" },
    retry: { status: "unknown" },
    revoked: { status: "refused" },
    denied: "Posting access to this exact conversation is unavailable",
    wakes: 1,
  });
  expect(effects.postOnly.wakeStatus).toBeUndefined();
  expect(effects.isolated.eventId).toBeUndefined();
  expect(posts).toBe(2);
});
