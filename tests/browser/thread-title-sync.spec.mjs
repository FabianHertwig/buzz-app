import { createHash } from "node:crypto";
import { test, expect } from "./fixture.mjs";
import { hoverMessage } from "./message-actions.mjs";
import { openSettings, settingsSections } from "./navigation.mjs";
import { open } from "./timeline.mjs";

const mediaOrigin = "https://primary.example/media/";
const imageTag = (url, filename) => [
  "imeta",
  `url ${url}`,
  "m image/svg+xml",
  "dim 320x180",
  `filename ${filename}`,
];

async function readAllSyncRows(page) {
  return page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("buzz-thread-title-sync-v1");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      if (!db.objectStoreNames.contains("records")) return [];
      return await new Promise((resolve, reject) => {
        const tx = db.transaction("records", "readonly");
        const req = tx.objectStore("records").getAll();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  });
}

test.use({
  pluginFixtures: true,
  enabledPlugins: ["fixture.session"],
  productionBroker: true,
  threadPlacement: "inline",
  historyCounts: { alpha: 3, beta: 1 },
});

async function waitForSyncReady(page) {
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const sync =
          window.fixtureRelay?.snapshot?.()?.session?.messages?.threadTitleSync;
        if (!sync) return null;
        await sync.ready();
        return {
          hasSet: typeof sync.set === "function",
          hasGet: typeof sync.get === "function",
          hasSubscribe: typeof sync.subscribe === "function",
          hasReady: typeof sync.ready === "function",
          hasSnapshot: "snapshot" in sync,
        };
      }),
    )
    .toEqual({
      hasSet: true,
      hasGet: true,
      hasSubscribe: true,
      hasReady: true,
      hasSnapshot: false,
    });
}

test("saves thread-title choices locally before syncing off-thread across stalled relay, two windows, and reload", async ({
  page,
  context,
  app,
}) => {
  await open(page, app);
  await waitForSyncReady(page);

  const first = app.append(
    "primary",
    "alpha",
    "First stalled sync title",
    true,
    true,
  );
  const second = app.append(
    "primary",
    "alpha",
    "Second reload sync title",
    true,
    true,
  );
  const third = app.append(
    "primary",
    "alpha",
    "Third live sync title",
    true,
    true,
  );
  const channelId = first.tags.find(([name]) => name === "h")?.[1];
  expect(channelId).toBeTruthy();

  const history = page.getByRole("region", { name: "Channel message history" });
  await expect(
    history.locator(`[data-message-id="${first.id}"]`),
  ).toBeVisible();
  await expect(
    history.locator(`[data-message-id="${second.id}"]`),
  ).toBeVisible();
  await expect(
    history.locator(`[data-message-id="${third.id}"]`),
  ).toBeVisible();

  // Hold background worker preflight queries while tracking publish attempts.
  let holdBackgroundQuery = true;
  let heldQuerySeen;
  const querySeen = new Promise((resolve) => {
    heldQuerySeen = resolve;
  });
  let releaseQueries;
  const queryGate = new Promise((resolve) => {
    releaseQueries = resolve;
  });
  const publishedForFirst = [];

  await context.route("**/api/relay/primary/query", async (route) => {
    const priority = route.request().headers()["x-buzz-read-priority"];
    if (holdBackgroundQuery && priority === "background") {
      heldQuerySeen();
      await queryGate;
    }
    await route.continue();
  });

  await context.route("**/api/relay/primary/publish", async (route) => {
    const body = route.request().postDataJSON();
    if (
      body?.kind === 40003 &&
      Array.isArray(body.tags) &&
      body.tags.some(([name, value]) => name === "e" && value === first.id)
    ) {
      publishedForFirst.push(body.id);
    }
    await route.continue();
  });

  // Save claim locally while the worker's background preflight is stalled.
  const firstReceipt = await page.evaluate(
    async ({ ch, id }) => {
      const sync =
        window.fixtureRelay.snapshot().session.messages.threadTitleSync;
      const receipt = await sync.set({ id }, true);
      const ref1 = sync.get(ch, id);
      const ref2 = sync.get(ch, id);
      return {
        receipt,
        refStable: ref1 === ref2 && ref1?.operationId === receipt.operationId,
      };
    },
    { ch: channelId, id: first.id },
  );

  expect(firstReceipt.receipt).toMatchObject({
    channelId,
    messageId: first.id,
    claimed: true,
    revision: 1,
    durability: "saved",
    status: "pending",
  });
  expect(firstReceipt.refStable).toBe(true);

  // Confirm the background worker actually started off-thread preflight.
  await querySeen;

  // Verify the intent is durably persisted in the dedicated store.
  const persistedCount = await page.evaluate(async (id) => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("buzz-thread-title-sync-v1");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      const rows = await new Promise((resolve, reject) => {
        const tx = db.transaction("records", "readonly");
        const req = tx.objectStore("records").getAll();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      return rows.filter((row) => row.messageId === id).length;
    } finally {
      db.close();
    }
  }, first.id);
  expect(persistedCount).toBe(1);

  // Open a second window while Window 1's worker is STILL blocked in relay I/O.
  const page2 = await context.newPage();
  try {
    await open(page2, app);
    await waitForSyncReady(page2);

    const hydratedInWindow2 = await page2.evaluate(
      ({ ch, id }) =>
        window.fixtureRelay
          .snapshot()
          .session.messages.threadTitleSync.get(ch, id),
      { ch: channelId, id: first.id },
    );
    expect(hydratedInWindow2).toMatchObject({
      messageId: first.id,
      claimed: true,
      revision: 1,
      status: "pending",
    });

    // Save Undo in Window 2 while Window 1's worker is still stalled.
    const undoReceipt = await page2.evaluate(async (id) => {
      return window.fixtureRelay
        .snapshot()
        .session.messages.threadTitleSync.set({ id }, false);
    }, first.id);
    expect(undoReceipt).toMatchObject({
      messageId: first.id,
      claimed: false,
      revision: 2,
      durability: "saved",
      status: "pending",
    });

    // BroadcastChannel propagates the newer local choice to Window 1 immediately.
    await expect
      .poll(() =>
        page.evaluate(
          ({ ch, id }) =>
            window.fixtureRelay
              .snapshot()
              .session.messages.threadTitleSync.get(ch, id),
          { ch: channelId, id: first.id },
        ),
      )
      .toMatchObject({
        claimed: false,
        revision: 2,
        status: "pending",
      });

    // Release the stalled relay: withdrawal before publish confirms with zero edits.
    holdBackgroundQuery = false;
    releaseQueries();

    await expect
      .poll(() =>
        page.evaluate(
          ({ ch, id }) =>
            window.fixtureRelay
              .snapshot()
              .session.messages.threadTitleSync.get(ch, id),
          { ch: channelId, id: first.id },
        ),
      )
      .toMatchObject({
        claimed: false,
        revision: 2,
        status: "confirmed",
      });
    expect(publishedForFirst).toEqual([]);
  } finally {
    await page2.close();
  }

  // Now simulate an uncertain delivery for the second message: the broker
  // receives and stores the edit, but the HTTP response drops right as the page
  // reloads. The reloaded window's worker must reconcile by readback, confirm
  // without publishing a duplicate edit, and collapse the row in the UI.
  let dropFirstSecondPublish = true;
  let publishAttemptSeen;
  const secondPublishHit = new Promise((resolve) => {
    publishAttemptSeen = resolve;
  });
  let releaseSecondPublish;
  const secondPublishGate = new Promise((resolve) => {
    releaseSecondPublish = resolve;
  });
  const publishedForSecond = [];

  await context.unroute("**/api/relay/primary/publish");
  await context.route("**/api/relay/primary/publish", async (route) => {
    const body = route.request().postDataJSON();
    if (
      body?.kind === 40003 &&
      Array.isArray(body.tags) &&
      body.tags.some(([name, value]) => name === "e" && value === second.id)
    ) {
      publishedForSecond.push(body.id);
      if (dropFirstSecondPublish) {
        dropFirstSecondPublish = false;
        publishAttemptSeen();
        await secondPublishGate;
        // Forward to the real broker so the relay stores the edit, then drop
        // the response so the client only sees an uncertain delivery.
        await route.fetch();
        await route.abort("failed");
        return;
      }
    }
    await route.continue();
  });

  const secondReceipt = await page.evaluate(async (id) => {
    return window.fixtureRelay
      .snapshot()
      .session.messages.threadTitleSync.set({ id }, true);
  }, second.id);
  expect(secondReceipt).toMatchObject({
    messageId: second.id,
    claimed: true,
    revision: 1,
    status: "pending",
  });

  await secondPublishHit;

  // Release the dropped-ACK publish so the relay stores the edit while the
  // client only observes an uncertain delivery (`status: "unknown"`), then
  // reload so a fresh window reconciles from IndexedDB without duplicating.
  releaseSecondPublish();
  await expect
    .poll(() =>
      page.evaluate(
        ({ ch, id }) =>
          window.fixtureRelay
            .snapshot()
            .session.messages.threadTitleSync.get(ch, id),
        { ch: channelId, id: second.id },
      ),
    )
    .toMatchObject({
      claimed: true,
      revision: 1,
      status: "unknown",
    });

  await page.reload();
  await waitForSyncReady(page);

  await expect
    .poll(() =>
      page.evaluate(
        ({ ch, id }) =>
          window.fixtureRelay
            .snapshot()
            .session.messages.threadTitleSync.get(ch, id),
        { ch: channelId, id: second.id },
      ),
    )
    .toMatchObject({
      claimed: true,
      revision: 1,
      status: "confirmed",
      editId: publishedForSecond[0],
    });
  expect(publishedForSecond).toHaveLength(1);

  // Confirming a fresh claim off-thread also collapses the row in the live UI.
  const thirdReceipt = await page.evaluate(async (id) => {
    return window.fixtureRelay
      .snapshot()
      .session.messages.threadTitleSync.set({ id }, true);
  }, third.id);
  expect(thirdReceipt).toMatchObject({
    messageId: third.id,
    claimed: true,
    revision: 1,
    status: "pending",
  });

  await expect
    .poll(() =>
      page.evaluate(
        ({ ch, id }) =>
          window.fixtureRelay
            .snapshot()
            .session.messages.threadTitleSync.get(ch, id),
        { ch: channelId, id: third.id },
      ),
    )
    .toMatchObject({
      claimed: true,
      revision: 1,
      status: "confirmed",
    });

  const reloadedHistory = page.getByRole("region", {
    name: "Channel message history",
  });
  await expect(
    reloadedHistory
      .locator(`[data-message-id="${third.id}"]`)
      .getByRole("button", { name: /^Thread by .+: Third live sync title/ }),
  ).toBeVisible();
});

test("stores no message plaintext or attachment metadata in browser IndexedDB during uncertain sends, recovers same ID on reload, keeps unverifiable changed-content sends uncertain, and handles Undo", async ({
  page,
  context,
  app,
}) => {
  await context.route("**/api/relay/primary/media?**", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="100%" height="100%" fill="#224466"/></svg>',
    }),
  );

  await open(page, app);
  await waitForSyncReady(page);

  const textMarker1 = "SYNTHETIC_BROWSER_TEXT_4109";
  const imetaMarker1 = "SYNTHETIC_BROWSER_IMETA_8821.svg";
  const textMarker2 = "SYNTHETIC_BROWSER_TEXT_7732";
  const imetaMarker2 = "SYNTHETIC_BROWSER_IMETA_6190.svg";
  const textMarker3 = "SYNTHETIC_BROWSER_ECHO_9312";
  const imetaMarker3 = "SYNTHETIC_BROWSER_IMETA_9312.svg";
  const url1 = `${mediaOrigin}${imetaMarker1}`;
  const url2 = `${mediaOrigin}${imetaMarker2}`;
  const url3 = `${mediaOrigin}${imetaMarker3}`;

  const msg1 = app.append(
    "primary",
    "alpha",
    `First ${textMarker1}\n\n![${imetaMarker1}](<${url1}>)`,
    true,
    true,
    undefined,
    undefined,
    [imageTag(url1, imetaMarker1)],
  );
  const msg2 = app.append(
    "primary",
    "alpha",
    `Second ${textMarker2}\n\n![${imetaMarker2}](<${url2}>)`,
    true,
    true,
    undefined,
    undefined,
    [imageTag(url2, imetaMarker2)],
  );
  const msg3 = app.append(
    "primary",
    "alpha",
    `Third ${textMarker3}\n\n![${imetaMarker3}](<${url3}>)`,
    true,
    true,
    undefined,
    undefined,
    [imageTag(url3, imetaMarker3)],
  );
  const channelId = msg1.tags.find(([name]) => name === "h")?.[1];
  expect(channelId).toBeTruthy();

  const history = page.getByRole("region", { name: "Channel message history" });
  await expect(history.locator(`[data-message-id="${msg1.id}"]`)).toBeVisible();
  await expect(history.locator(`[data-message-id="${msg2.id}"]`)).toBeVisible();
  await expect(history.locator(`[data-message-id="${msg3.id}"]`)).toBeVisible();

  const dropTargets = new Set([msg1.id, msg2.id]);
  const changedContent = "Changed content on another device";
  const publishedForMsg1 = [];
  const publishedForMsg2 = [];
  const msg2PreflightTimes = [];
  let remoteEditId = "";
  let remoteEditConfirmed;
  const remoteEditPublished = new Promise((resolve) => {
    remoteEditConfirmed = resolve;
  });

  await context.route("**/api/relay/primary/query", async (route) => {
    if (route.request().headers()["x-buzz-read-priority"] === "background") {
      const filters = route.request().postDataJSON();
      if (
        Array.isArray(filters) &&
        filters.some(
          (filter) =>
            Array.isArray(filter?.["#e"]) && filter["#e"].includes(msg2.id),
        )
      ) {
        msg2PreflightTimes.push(Date.now());
      }
    }
    await route.continue();
  });

  await context.route("**/api/relay/primary/publish", async (route) => {
    const body = route.request().postDataJSON();
    if (body?.kind === 40003 && Array.isArray(body.tags)) {
      const targetId = body.tags.find(([name]) => name === "e")?.[1];
      const hasThreadTitleTag = body.tags.some(
        ([name]) => name === "thread-title",
      );
      if (
        targetId === msg2.id &&
        body.content === changedContent &&
        !hasThreadTitleTag
      ) {
        remoteEditId = body.id;
        await route.continue();
        remoteEditConfirmed(body.id);
        return;
      }
      if (targetId === msg1.id) publishedForMsg1.push(body);
      if (targetId === msg2.id) publishedForMsg2.push(body);
      if (targetId === msg3.id) {
        app.report.relayFailures ??= [];
        app.report.relayFailures.push(route.request().url());
        await route.fulfill({
          status: 403,
          contentType: "application/json",
          body: JSON.stringify({
            error: `restricted: ${body.content} ${url3}`,
          }),
        });
        return;
      }
      if (targetId && dropTargets.has(targetId)) {
        // Abort before the relay receives it so the send is genuinely uncertain
        // and absent on the relay until reconstructed from live relay state.
        await route.abort("failed");
        return;
      }
    }
    await route.continue();
  });

  // Part 1: Uncertain send on msg1 -> inspect raw IndexedDB row -> reload ->
  // reconstruct and publish exact same editId with preserved text & imeta.
  await page.evaluate(
    (id) =>
      window.fixtureRelay
        .snapshot()
        .session.messages.threadTitleSync.set({ id }, true),
    msg1.id,
  );
  await expect
    .poll(() =>
      page.evaluate(
        ({ ch, id }) =>
          window.fixtureRelay
            .snapshot()
            .session.messages.threadTitleSync.get(ch, id),
        { ch: channelId, id: msg1.id },
      ),
    )
    .toMatchObject({ status: "unknown" });

  expect(publishedForMsg1).toHaveLength(1);
  const firstEditId = publishedForMsg1[0].id;

  const rawRows1 = await readAllSyncRows(page);
  const rawRow1 = rawRows1.find((row) => row.messageId === msg1.id);
  expect(rawRow1).toBeTruthy();
  expect(rawRow1.uncertainEdits?.map((entry) => entry.editId)).toEqual([
    firstEditId,
  ]);
  expect(rawRow1.uncertainEdits?.[0]?.sig).toMatch(/^[0-9a-f]{128}$/);
  const serialized1 = JSON.stringify(rawRow1);
  expect(serialized1).not.toContain(textMarker1);
  expect(serialized1).not.toContain(imetaMarker1);
  expect(serialized1).not.toContain(mediaOrigin);
  expect(serialized1).not.toContain("signedEvent");
  expect(serialized1).not.toContain('"content"');
  expect(serialized1).not.toContain('"tags"');

  // Allow publishes again and reload: after the 5s retransmit grace window,
  // the worker must reconstruct and publish the exact same editId.
  dropTargets.delete(msg1.id);
  await page.reload();
  await waitForSyncReady(page);

  await expect
    .poll(
      () =>
        page.evaluate(
          ({ ch, id }) =>
            window.fixtureRelay
              .snapshot()
              .session.messages.threadTitleSync.get(ch, id),
          { ch: channelId, id: msg1.id },
        ),
      { timeout: 15_000 },
    )
    .toMatchObject({
      claimed: true,
      revision: 1,
      status: "confirmed",
      editId: firstEditId,
    });
  expect(publishedForMsg1).toHaveLength(2);
  expect(publishedForMsg1[1].id).toBe(firstEditId);
  expect(publishedForMsg1[1].content).toContain(textMarker1);
  expect(JSON.stringify(publishedForMsg1[1].tags)).toContain(imetaMarker1);

  // Part 2: Uncertain send on msg2 -> relay content changes before reload ->
  // earlier send cannot be verified and must stay uncertain without publishing
  // a duplicate edit -> Undo saves and confirms against the changed content.
  await page.evaluate(
    (id) =>
      window.fixtureRelay
        .snapshot()
        .session.messages.threadTitleSync.set({ id }, true),
    msg2.id,
  );
  await expect
    .poll(() =>
      page.evaluate(
        ({ ch, id }) =>
          window.fixtureRelay
            .snapshot()
            .session.messages.threadTitleSync.get(ch, id),
        { ch: channelId, id: msg2.id },
      ),
    )
    .toMatchObject({ status: "unknown" });

  expect(publishedForMsg2).toHaveLength(1);
  const uncertainEditId = publishedForMsg2[0].id;
  const rawRows2 = await readAllSyncRows(page);
  const rawRow2 = rawRows2.find((row) => row.messageId === msg2.id);
  expect(rawRow2).toBeTruthy();
  const msg2RecordedAt = rawRow2.uncertainEdits?.[0]?.recordedAt ?? Date.now();
  const serialized2 = JSON.stringify(rawRow2);
  expect(serialized2).not.toContain(textMarker2);
  expect(serialized2).not.toContain(imetaMarker2);
  expect(serialized2).not.toContain("signedEvent");

  // Another client edits msg2's content on the relay after the uncertain send.
  // Wait for its publish, confirmation readback, and outbox settlement so the
  // relay has stored and echoed the edited content before reload.
  const remoteEditConfirmRead = page.waitForResponse((response) => {
    if (!response.url().includes("/api/relay/primary/query")) return false;
    const filters = response.request().postDataJSON();
    return (
      Array.isArray(filters) &&
      filters.some(
        (filter) =>
          Array.isArray(filter?.ids) &&
          remoteEditId !== "" &&
          filter.ids.includes(remoteEditId),
      )
    );
  });
  await page.evaluate(
    async ({ id, content }) => {
      await window.fixtureRelay
        .snapshot()
        .session.messages.edit(id, content, id);
    },
    { id: msg2.id, content: changedContent },
  );
  await remoteEditPublished;
  await remoteEditConfirmRead;
  await expect
    .poll(() =>
      page.evaluate(
        (id) =>
          window.fixtureRelay
            .snapshot()
            .session.outbox.snapshot()
            .some((item) => item.event.id === id || item.signed?.id === id),
        remoteEditId,
      ),
    )
    .toBe(false);
  await expect(history.locator(`[data-message-id="${msg2.id}"]`)).toContainText(
    changedContent,
  );

  dropTargets.delete(msg2.id);
  await page.reload();
  await waitForSyncReady(page);

  // Wait until at least two post-grace-window preflight queries run for msg2
  // so we prove the first recovery attempt finished evaluating reconstruction,
  // deliberately kept the unverifiable earlier send uncertain, and scheduled
  // the next bounded retry without publishing any duplicate edit.
  await expect
    .poll(
      () =>
        msg2PreflightTimes.filter((time) => time >= msg2RecordedAt + 5_000)
          .length,
      { timeout: 20_000 },
    )
    .toBeGreaterThanOrEqual(2);

  expect(publishedForMsg2).toHaveLength(1);
  const stateAfterChangedReload = await page.evaluate(
    ({ ch, id }) =>
      window.fixtureRelay
        .snapshot()
        .session.messages.threadTitleSync.get(ch, id),
    { ch: channelId, id: msg2.id },
  );
  expect(stateAfterChangedReload).toMatchObject({
    claimed: true,
    revision: 1,
    status: "unknown",
    editId: uncertainEditId,
  });

  // Undo publishes a real withdrawal preserving the edited body (never falsely
  // short-circuiting on an untagged body edit) and retires the superseded
  // earlier uncertain send once confirmed above it, storing zero plaintext.
  const undoReceipt = await page.evaluate(
    (id) =>
      window.fixtureRelay
        .snapshot()
        .session.messages.threadTitleSync.set({ id }, false),
    msg2.id,
  );
  expect(undoReceipt).toMatchObject({
    claimed: false,
    revision: 2,
    durability: "saved",
    status: "pending",
  });
  await expect
    .poll(() =>
      page.evaluate(
        ({ ch, id }) =>
          window.fixtureRelay
            .snapshot()
            .session.messages.threadTitleSync.get(ch, id),
        { ch: channelId, id: msg2.id },
      ),
    )
    .toMatchObject({
      claimed: false,
      revision: 2,
      status: "confirmed",
    });

  expect(publishedForMsg2).toHaveLength(2);
  expect(publishedForMsg2[1].content).toBe(changedContent);
  expect(publishedForMsg2[1].tags).toContainEqual(["thread-title", "0"]);
  expect(publishedForMsg2[1].created_at).toBeGreaterThan(
    publishedForMsg2[0].created_at,
  );

  const rawRowsAfterUndo = await readAllSyncRows(page);
  const rawRowAfterUndo = rawRowsAfterUndo.find(
    (row) => row.messageId === msg2.id,
  );
  expect(rawRowAfterUndo?.uncertainEdits ?? []).toEqual([]);
  const serializedAfterUndo = JSON.stringify(rawRowAfterUndo);
  expect(serializedAfterUndo).not.toContain(changedContent);
  expect(serializedAfterUndo).not.toContain(textMarker2);
  expect(serializedAfterUndo).not.toContain(imetaMarker2);

  // Part 3: A 403 refusal echoing message text and attachment URL never
  // persists those markers in raw IndexedDB or exposes them on public readback.
  await page.evaluate(
    (id) =>
      window.fixtureRelay
        .snapshot()
        .session.messages.threadTitleSync.set({ id }, true),
    msg3.id,
  );
  await expect
    .poll(() =>
      page.evaluate(
        ({ ch, id }) =>
          window.fixtureRelay
            .snapshot()
            .session.messages.threadTitleSync.get(ch, id),
        { ch: channelId, id: msg3.id },
      ),
    )
    .toMatchObject({
      claimed: true,
      status: "refused",
      error: "The relay refused this thread-title update",
    });

  const publicRefused = await page.evaluate(
    ({ ch, id }) =>
      window.fixtureRelay
        .snapshot()
        .session.messages.threadTitleSync.get(ch, id),
    { ch: channelId, id: msg3.id },
  );
  const rawRowsAfterRefusal = await readAllSyncRows(page);
  const rawRefusedRow = rawRowsAfterRefusal.find(
    (row) => row.messageId === msg3.id,
  );
  expect(rawRefusedRow).toBeTruthy();
  expect(rawRefusedRow?.uncertainEdits ?? []).toEqual([]);
  const serializedRefusedRaw = JSON.stringify(rawRefusedRow);
  const serializedRefusedPublic = JSON.stringify(publicRefused);
  expect(serializedRefusedRaw).not.toContain(textMarker3);
  expect(serializedRefusedRaw).not.toContain(imetaMarker3);
  expect(serializedRefusedPublic).not.toContain(textMarker3);
  expect(serializedRefusedPublic).not.toContain(imetaMarker3);
});

test("purges only the departing partition in browser IndexedDB on Remove from this device and reopens the same store after connection close", async ({
  page,
  app,
}) => {
  // Record real IDBDatabase handles opened by the app's live
  // browserThreadTitleSyncStorage without altering IndexedDB behavior.
  await page.addInitScript(() => {
    const captured = [];
    window.__capturedThreadTitleSyncDbs = captured;
    const originalOpen = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function (...args) {
      const req = originalOpen.apply(this, args);
      if (args[0] === "buzz-thread-title-sync-v1") {
        req.addEventListener("success", () => {
          captured.push(req.result);
        });
      }
      return req;
    };
  });

  await open(page, app);
  await waitForSyncReady(page);

  const msg = app.append(
    "primary",
    "alpha",
    "Partition isolation browser test",
    true,
    true,
  );
  const channelId = msg.tags.find(([name]) => name === "h")?.[1];
  expect(channelId).toBeTruthy();

  const history = page.getByRole("region", { name: "Channel message history" });
  await expect(history.locator(`[data-message-id="${msg.id}"]`)).toBeVisible();

  // Save a real choice through the app's live browserThreadTitleSyncStorage.
  await page.evaluate(
    (id) =>
      window.fixtureRelay
        .snapshot()
        .session.messages.threadTitleSync.set({ id }, true),
    msg.id,
  );
  await expect
    .poll(() =>
      page.evaluate(
        ({ ch, id }) =>
          window.fixtureRelay
            .snapshot()
            .session.messages.threadTitleSync.get(ch, id),
        { ch: channelId, id: msg.id },
      ),
    )
    .toMatchObject({ claimed: true, revision: 1, status: "confirmed" });

  // Close the real Chromium IDBDatabase connection(s) held by the live
  // browserThreadTitleSyncStorage handle, then write again through the SAME
  // live handle to verify it reopens cleanly on InvalidStateError / close.
  const reopenResult = await page.evaluate(async (id) => {
    const captured = window.__capturedThreadTitleSyncDbs ?? [];
    const before = captured.length;
    for (const db of captured) db.close();
    const receipt = await window.fixtureRelay
      .snapshot()
      .session.messages.threadTitleSync.set({ id }, false);
    return {
      before,
      after: captured.length,
      receipt,
    };
  }, msg.id);

  expect(reopenResult.before).toBeGreaterThan(0);
  expect(reopenResult.after).toBeGreaterThan(reopenResult.before);
  expect(reopenResult.receipt).toMatchObject({
    claimed: false,
    revision: 2,
    durability: "saved",
  });

  await expect
    .poll(() =>
      page.evaluate(
        ({ ch, id }) =>
          window.fixtureRelay
            .snapshot()
            .session.messages.threadTitleSync.get(ch, id),
        { ch: channelId, id: msg.id },
      ),
    )
    .toMatchObject({ claimed: false, revision: 2, status: "confirmed" });

  // Seed both surviving partitions in real browser IndexedDB alongside the
  // departing primary:viewer partition.
  const rowsBeforePurge = await readAllSyncRows(page);
  const departingRow = rowsBeforePurge.find((row) => row.messageId === msg.id);
  expect(departingRow).toBeTruthy();
  const departingScope = departingRow.scope;
  const otherViewer = "b".repeat(64);
  const otherOrigin = "https://other.example";
  const otherViewerScope = `${departingRow.origin}:${otherViewer}`;
  const otherCommunityScope = `${otherOrigin}:${departingRow.viewer}`;

  await page.evaluate(
    async ({
      baseRow,
      otherViewerScope,
      otherViewer,
      otherCommunityScope,
      otherOrigin,
    }) => {
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open("buzz-thread-title-sync-v1");
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      try {
        await new Promise((resolve, reject) => {
          const tx = db.transaction("records", "readwrite", {
            durability: "strict",
          });
          const store = tx.objectStore("records");
          store.put({
            ...baseRow,
            scope: otherViewerScope,
            viewer: otherViewer,
            operationId: "survivor-other-viewer",
          });
          store.put({
            ...baseRow,
            scope: otherCommunityScope,
            origin: otherOrigin,
            operationId: "survivor-other-community",
          });
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error);
        });
      } finally {
        db.close();
      }
    },
    {
      baseRow: departingRow,
      otherViewerScope,
      otherViewer,
      otherCommunityScope,
      otherOrigin,
    },
  );

  const seededRows = await readAllSyncRows(page);
  expect([...new Set(seededRows.map((row) => row.scope))].sort()).toEqual(
    [departingScope, otherViewerScope, otherCommunityScope].sort(),
  );
  expect(
    seededRows.some(
      (row) =>
        row.scope === departingScope &&
        String(row.messageId).startsWith("edit-floor:"),
    ),
  ).toBe(true);

  // Trigger the real departure path: Settings -> Leave or remove -> Remove from this device.
  await openSettings(page);
  await settingsSections(page)
    .getByRole("button", { name: "Leave or remove", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Leave or remove", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Remove from this device", exact: true })
    .click();
  const dialog = page.getByRole("alertdialog", {
    name: "Remove Primary from this device?",
  });
  await expect(dialog).toBeVisible();
  await dialog
    .getByRole("button", { name: "Remove from this device", exact: true })
    .click();
  await expect(
    page.getByText(
      "Primary — https://primary.example was removed from this device. Your membership wasn’t changed. You can add it again later.",
      { exact: true },
    ),
  ).toBeVisible();

  // Departing partition is gone; both survivors remain intact in browser IndexedDB.
  const rowsAfterPurge = await readAllSyncRows(page);
  expect(rowsAfterPurge.map((row) => row.scope).sort()).toEqual(
    [otherViewerScope, otherCommunityScope].sort(),
  );
  expect(
    rowsAfterPurge.find((row) => row.scope === otherViewerScope)?.operationId,
  ).toBe("survivor-other-viewer");
  expect(
    rowsAfterPurge.find((row) => row.scope === otherCommunityScope)
      ?.operationId,
  ).toBe("survivor-other-community");
});

test("drops stale thread-title sync records after an older build removes the community without clearing buzz-thread-title-sync-v1", async ({
  page,
  context,
  app,
}) => {
  await open(page, app);
  await waitForSyncReady(page);

  const msg = app.append(
    "primary",
    "alpha",
    "Downgrade removal epoch test",
    true,
    true,
  );
  const channelId = msg.tags.find(([name]) => name === "h")?.[1];
  expect(channelId).toBeTruthy();

  const history = page.getByRole("region", { name: "Channel message history" });
  await expect(history.locator(`[data-message-id="${msg.id}"]`)).toBeVisible();

  let holdQueries = true;
  const published = [];
  await context.route("**/api/relay/primary/query", async (route) => {
    if (
      holdQueries &&
      route.request().headers()["x-buzz-read-priority"] === "background"
    ) {
      await route.abort("failed");
      return;
    }
    await route.continue();
  });
  await context.route("**/api/relay/primary/publish", async (route) => {
    const body = route.request().postDataJSON();
    if (
      body?.kind === 40003 &&
      Array.isArray(body.tags) &&
      body.tags.some(([name, value]) => name === "e" && value === msg.id)
    ) {
      published.push(body);
    }
    await route.continue();
  });

  // Save a pending choice while background sync cannot reach the relay.
  const receipt = await page.evaluate(
    (id) =>
      window.fixtureRelay
        .snapshot()
        .session.messages.threadTitleSync.set({ id }, true),
    msg.id,
  );
  expect(receipt).toMatchObject({ status: "pending", claimed: true });

  const rowsBefore = await readAllSyncRows(page);
  const savedRow = rowsBefore.find((row) => row.messageId === msg.id);
  expect(savedRow).toBeTruthy();
  expect(typeof savedRow.partitionEpoch).toBe("string");

  // Simulate an older build's `purgeRelayPartition`: clear `buzz-view.v1`
  // entries for this scope while leaving `buzz-thread-title-sync-v1` intact.
  await page.evaluate((scope) => {
    const prefix = `buzz-view.v1:${JSON.stringify([scope]).slice(0, -1)},`;
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(prefix)) keys.push(key);
    }
    for (const key of keys) localStorage.removeItem(key);
  }, savedRow.scope);

  // Reopen on the newer build with the same account and relay reachable:
  // hydration must purge the orphaned record and publish zero edits.
  holdQueries = false;
  await page.reload();
  await waitForSyncReady(page);

  await expect
    .poll(async () => {
      const rows = await readAllSyncRows(page);
      return rows.some((row) => row.messageId === msg.id);
    })
    .toBe(false);

  const after = await page.evaluate(
    ({ ch, id }) =>
      window.fixtureRelay
        .snapshot()
        .session.messages.threadTitleSync.get(ch, id),
    { ch: channelId, id: msg.id },
  );
  expect(after).toBeUndefined();
  expect(published).toHaveLength(0);
});

async function readAllOutboxRows(page) {
  return page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("buzz-outbox-v2");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      if (!db.objectStoreNames.contains("events")) return [];
      return await new Promise((resolve, reject) => {
        const tx = db.transaction("events", "readonly");
        const req = tx.objectStore("events").getAll();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  });
}

test("syncs thread-title claim after composer send and edit with retained delivered outbox rows across reload, preserving content and attachments", async ({
  page,
  context,
  app,
}) => {
  const attachmentBytes = Buffer.from("attachment body");
  const attachmentSha = createHash("sha256")
    .update(attachmentBytes)
    .digest("hex");
  await context.route("**/api/relay/primary/upload", (route) =>
    route.fulfill({
      json: {
        name: "notes.txt",
        url: `${mediaOrigin}${attachmentSha}.txt`,
        sha256: attachmentSha,
        type: "text/plain",
        size: attachmentBytes.length,
      },
    }),
  );

  await open(page, app);
  await waitForSyncReady(page);

  const form = page.locator("form").filter({
    has: page.getByRole("textbox", { name: "Message #Alpha", exact: true }),
  });
  await expect(form).toBeVisible();

  await form.getByLabel("Choose attachments").setInputFiles({
    name: "notes.txt",
    mimeType: "text/plain",
    buffer: attachmentBytes,
  });
  await expect(
    form.getByRole("button", { name: "Remove notes.txt", exact: true }),
  ).toBeVisible();

  const composer = form.getByRole("textbox", {
    name: "Message #Alpha",
    exact: true,
  });
  await composer.fill("Composer original caption");
  await form.getByRole("button", { name: "Send message", exact: true }).click();

  await expect
    .poll(
      () =>
        app.report.publications.filter(
          ({ event: item }) =>
            item.kind === 9 &&
            item.content.includes("Composer original caption"),
        ).length,
    )
    .toBe(1);

  const sentEvent = app.report.publications.find(
    ({ event: item }) =>
      item.kind === 9 && item.content.includes("Composer original caption"),
  ).event;
  const channelId = sentEvent.tags.find(([name]) => name === "h")?.[1];
  const originalImeta = sentEvent.tags.filter(([name]) => name === "imeta");
  expect(channelId).toBeTruthy();
  expect(originalImeta.length).toBeGreaterThan(0);

  const row = page.locator(
    `[data-channel-timeline] [data-message-id="${sentEvent.id}"]`,
  );
  await expect(row).toBeVisible();

  // Edit the message through the real composer edit flow.
  await hoverMessage(row);
  await row.getByRole("button", { name: "More message actions" }).click();
  await page
    .getByRole("menuitem", { name: "Edit message", exact: true })
    .click();
  const editor = page.getByRole("textbox", {
    name: "Edit message",
    exact: true,
  });
  await expect(editor).toBeFocused();
  const editedText = sentEvent.content.replace(
    "Composer original caption",
    "Composer edited caption",
  );
  expect(editedText).not.toBe(sentEvent.content);
  await editor.fill(editedText);
  await page.getByRole("button", { name: "Save changes" }).click();

  await expect
    .poll(
      () =>
        app.report.publications.filter(
          ({ event: item }) =>
            item.kind === 40003 &&
            item.tags.some(
              ([name, value]) => name === "e" && value === sentEvent.id,
            ) &&
            item.content.includes("Composer edited caption"),
        ).length,
    )
    .toBe(1);

  const bodyEditEvent = app.report.publications.find(
    ({ event: item }) =>
      item.kind === 40003 &&
      item.tags.some(([name, value]) => name === "e" && value === sentEvent.id),
  ).event;

  // Confirm buzz-outbox-v2 retains delivered ('seen') rows for both the
  // composer send and the edit before and after a full browser reload.
  const findOutboxOp = (rows, eventId) =>
    rows
      .map((r) => r?.operation)
      .find(
        (op) => op && (op.signed?.id === eventId || op.event?.id === eventId),
      );
  await expect
    .poll(async () => {
      const outboxRows = await readAllOutboxRows(page);
      return {
        sendDelivery: findOutboxOp(outboxRows, sentEvent.id)?.delivery,
        editDelivery: findOutboxOp(outboxRows, bodyEditEvent.id)?.delivery,
      };
    })
    .toEqual({ sendDelivery: "seen", editDelivery: "seen" });

  await page.reload();
  await waitForSyncReady(page);

  const outboxRowsAfterReload = await readAllOutboxRows(page);
  expect(findOutboxOp(outboxRowsAfterReload, sentEvent.id)?.delivery).toBe(
    "seen",
  );
  expect(findOutboxOp(outboxRowsAfterReload, bodyEditEvent.id)?.delivery).toBe(
    "seen",
  );

  // Claiming the message as a thread title must not stall behind the retained
  // delivered outbox rows, must not delete them, and must publish exactly one
  // thread-title edit preserving the edited content and attachment imeta tags.
  const receipt = await page.evaluate(
    (id) =>
      window.fixtureRelay
        .snapshot()
        .session.messages.threadTitleSync.set({ id }, true),
    sentEvent.id,
  );
  expect(receipt).toMatchObject({
    claimed: true,
    revision: 1,
    durability: "saved",
  });

  await expect
    .poll(() =>
      page.evaluate(
        ({ ch, id }) =>
          window.fixtureRelay
            .snapshot()
            .session.messages.threadTitleSync.get(ch, id),
        { ch: channelId, id: sentEvent.id },
      ),
    )
    .toMatchObject({
      claimed: true,
      revision: 1,
      status: "confirmed",
    });

  const titleEdits = app.report.publications
    .map(({ event: item }) => item)
    .filter(
      (item) =>
        item.kind === 40003 &&
        item.tags.some(
          ([name, value]) => name === "e" && value === sentEvent.id,
        ) &&
        item.tags.some(([name]) => name === "thread-title"),
    );
  expect(titleEdits).toHaveLength(1);
  expect(titleEdits[0].content).toBe(bodyEditEvent.content);
  expect(titleEdits[0].tags.filter(([name]) => name === "imeta")).toEqual(
    originalImeta,
  );
  expect(titleEdits[0].tags).toContainEqual(["thread-title", "1"]);

  // Retained delivered outbox rows must remain intact (not deleted).
  const outboxRowsAfterTitleSync = await readAllOutboxRows(page);
  expect(findOutboxOp(outboxRowsAfterTitleSync, sentEvent.id)?.delivery).toBe(
    "seen",
  );
  expect(
    findOutboxOp(outboxRowsAfterTitleSync, bodyEditEvent.id)?.delivery,
  ).toBe("seen");
});
