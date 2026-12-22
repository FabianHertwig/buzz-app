import { generateSecretKey, getPublicKey } from "nostr-tools";
import { test, expect } from "./fixture.mjs";
import { open } from "./timeline.mjs";

test.use({
  productionBroker: true,
  pluginFixtures: true,
  readState: true,
  threadUnread: true,
  historyCounts: { alpha: 20, beta: 1 },
});

// The first page of a thread holds its newest ten replies, so whoever the
// viewer last tagged can be older than everything the reply box can see.
for (const { started, opener } of [
  { started: "someone else", opener: "signPeer" },
  { started: "the viewer, tagging another agent", opener: "sign" },
])
  test(`a reply in a long thread started by ${started} goes to the agent the viewer last tagged`, async ({
    page,
    app,
  }) => {
    const agents = ["Harbor", "Meadow"].map((name) => {
      const key = generateSecretKey();
      app.serveProfile(key, { name, is_agent: true });
      return { key, pubkey: getPublicKey(key) };
    });
    const [other, tagged] = agents;
    app.serveMembers(
      "alpha",
      agents.map(({ pubkey }) => pubkey),
    );
    const history = app.histories.get("primary/alpha");
    let time = history.at(-1).created_at;
    const message = (signer, content, tags = []) =>
      app[signer]({
        kind: 9,
        content,
        created_at: ++time,
        tags: [["h", "alpha"], ...tags],
      });
    const root = message(
      opener,
      "Long thread root",
      opener === "sign" ? [["p", other.pubkey]] : [],
    );
    history.push(root);
    const inThread = ["e", root.id, "", "reply"];
    app.serveThreadReplies(root.id, [
      message("sign", "@Meadow please start", [inThread, ["p", tagged.pubkey]]),
      ...Array.from({ length: 70 }, (_, i) =>
        // Tall, and more than two pages, so a page loaded ahead can't reach
        // the viewer's message.
        message(
          "signPeer",
          `Progress ${i + 1}\n\n${"Another step is done.\n\n".repeat(6)}`,
          [inThread],
        ),
      ),
    ]);

    const thread = page.getByRole("region", {
      name: "Thread messages",
      exact: true,
    });
    const openThread = async () => {
      await open(page, app);
      await page.evaluate(
        ({ id, viewer }) => {
          void window.fixtureNavigation.open({
            version: 1,
            kind: "conversation",
            channelId: "alpha",
            messageId: id,
            threadRootId: id,
            scope: { viewer, communityOrigin: "https://primary.example" },
          });
        },
        { id: root.id, viewer: app.viewer },
      );
    };
    const latest = thread.getByText("Progress 70", { exact: true });
    await openThread();
    if (opener === "sign") {
      // Their own thread's replies are unread, which loads back to the first
      // of them. Read to the end, so it reopens at its newest page.
      const before = app.report.readPublications.length;
      await expect(async () => {
        await thread.hover();
        await page.mouse.wheel(0, 3000);
        await expect(latest).toBeInViewport({ timeout: 500 });
        expect(app.report.readPublications.length).toBeGreaterThan(before);
      }).toPass({ timeout: 30_000 });
    }
    await openThread();
    await expect(latest).toBeVisible();
    const input = page.locator(
      '[aria-label="Reply to thread"][role="textbox"]',
    );
    await expect(input).toHaveJSProperty("value", "@Meadow ");
    await input.click();
    await input.press("End");
    await input.pressSequentially("carry on");
    await input.press("Enter");
    await expect
      .poll(() =>
        history
          .find(({ content }) => content.includes("carry on"))
          ?.tags.filter(([name]) => name === "p"),
      )
      .toEqual([["p", tagged.pubkey]]);
  });
