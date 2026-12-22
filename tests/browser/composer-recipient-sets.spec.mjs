import { test, expect } from "./source-fixture.mjs";
import { watchPageErrors } from "./page-errors.mjs";

test.use({ video: "on", threadPlacement: "inline" });

test("switches contact and latest-message defaults and preserves the edited reply's outgoing tags", async ({
  page,
}) => {
  const errors = watchPageErrors(page);
  await page.goto(
    "/tests/fixtures/mentions.html?test-controls&recipient-sets&identity-names",
  );
  const input = page.getByRole("textbox");
  await expect(input).toBeVisible();
  await page.getByRole("button", { name: "Load history", exact: true }).click();
  await expect(input).toHaveJSProperty("value", "@Honey @Other Honey ");
  await page.getByRole("button", { name: "Use contact", exact: true }).click();
  await expect(input).toHaveJSProperty("value", "@Honey ");
  await page
    .getByRole("button", { name: "No recipients", exact: true })
    .click();
  await expect(input).toHaveJSProperty("value", "");
  await page
    .getByRole("button", { name: "Use latest message", exact: true })
    .click();
  await expect(input).toHaveJSProperty("value", "@Honey @Other Honey ");
  await input.click();
  await input.press("End");
  await input.pressSequentially("Reply from the handoff");
  await page.getByRole("button", { name: "Use contact", exact: true }).click();
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => window.mentionFixture.publications.length))
    .toBe(1);
  const sent = await page.evaluate(() => ({
    tags: window.mentionFixture.publications[0].tags.filter(
      ([tag]) => tag === "p",
    ),
    keys: [window.mentionFixture.first, window.mentionFixture.second],
  }));
  expect(sent.tags).toEqual(sent.keys.map((key) => ["p", key]));
  await expect
    .poll(() =>
      page.evaluate(() =>
        JSON.parse(
          localStorage.getItem('buzz-view.v1:["mentions-fixture","draft:c"]') ??
            "null",
        ),
      ),
    )
    .toMatchObject({ text: "", recipients: [] });
  await page
    .getByRole("button", { name: "Use latest message", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Reopen composer", exact: true })
    .click();
  await expect(input).toHaveJSProperty("value", "@Honey @Other Honey ");
  expect(errors.unexplained()).toEqual([]);
  await input.click();
  await input.press("ControlOrMeta+A");
  await input.press("Backspace");
  await expect(input).toHaveJSProperty("value", "");
  await page
    .getByRole("button", { name: "Reopen composer", exact: true })
    .click();
  await expect(input).toHaveJSProperty("value", "");
  expect(errors.unexplained()).toEqual([]);
});

for (const [saved, edit] of [
  ["chosen", "typing"],
  ["chosen", "untouched"],
  ["chosen", "picked"],
  ["chosen", "cleared"],
  ["blank", "typing"],
  ["same", "typing"],
  ["absent", "typing"],
]) {
  test(`a confirmed reply preserves ${saved} recipients after held ${edit}`, async ({
    page,
  }) => {
    const errors = watchPageErrors(page);
    await page.goto(
      "/tests/fixtures/mentions.html?recipient-sets&held-recipients&invocation&identity-names",
    );
    const input = page.getByRole("textbox");
    await expect(input).toHaveJSProperty("value", "@Other Honey ");
    if (saved !== "absent") {
      await input.fill("");
      if (saved !== "blank") {
        await input.pressSequentially(saved === "same" ? "@Other" : "@Honey");
        await page
          .getByRole("option", {
            name: saved === "same" ? /^Other Honey\b/ : /^Honey\b/,
          })
          .click();
        await input.pressSequentially("Saved words");
      }
    }
    await page.getByRole("button", { name: "Hold reply", exact: true }).click();
    await expect(input).toHaveJSProperty("value", "@Other Honey ");
    if (edit === "picked") {
      await input.fill("");
      await input.pressSequentially("@Other");
      await page.getByRole("option", { name: /^Other Honey\b/ }).click();
    } else if (edit === "cleared") await input.fill("");
    if (edit !== "untouched") {
      await input.press("End");
      await input.pressSequentially("Held words");
    }
    const send = page.getByRole("button", {
      name: "Send message",
      exact: true,
    });
    await expect(send).toBeDisabled();
    await input.press("Enter");
    await page
      .getByRole("button", { name: "Reopen composer", exact: true })
      .click();
    expect(
      await page.evaluate(() =>
        window.mentionFixture.publications.filter((e) => e.kind === 9),
      ),
    ).toEqual([]);
    await page
      .getByRole("button", { name: "Confirm reply", exact: true })
      .click();
    if (saved === "chosen" || saved === "same")
      await expect(input).toContainText("Saved words");
    if (edit !== "untouched") await expect(input).toContainText("Held words");
    // Carrying twice or reopening must neither restore the automatic tag nor resend.
    await page
      .getByRole("button", { name: "Reopen composer", exact: true })
      .click();
    await expect(send).toBeEnabled();
    await send.click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            window.mentionFixture.publications.filter((e) => e.kind === 9)
              .length,
        ),
      )
      .toBe(1);
    const sent = await page.evaluate(() => ({
      events: window.mentionFixture.publications.filter((e) => e.kind === 9),
      first: window.mentionFixture.first,
      second: window.mentionFixture.second,
      invocation: window.mentionFixture.invocation,
    }));
    const [event] = sent.events;
    expect(event.tags.filter(([tag]) => tag === "p")).toEqual(
      (saved === "blank"
        ? []
        : saved === "same" || saved === "absent"
          ? [sent.second]
          : edit === "picked"
            ? [sent.first, sent.second]
            : [sent.first]
      ).map((key) => ["p", key]),
    );
    expect(event.tags).toContainEqual([
      "e",
      sent.invocation.rootId,
      "",
      "root",
    ]);
    expect(event.tags).toContainEqual([
      "e",
      sent.invocation.anchorId,
      "",
      "reply",
    ]);
    if (saved === "chosen" || saved === "same")
      expect(event.content).toContain("Saved words");
    if (edit !== "untouched") expect(event.content).toContain("Held words");
    await page
      .getByRole("button", { name: "Reopen composer", exact: true })
      .click();
    await expect(input).not.toContainText("Saved words");
    expect(
      await page.evaluate(
        () =>
          window.mentionFixture.publications.filter((e) => e.kind === 9).length,
      ),
    ).toBe(1);
    expect(errors.unexplained()).toEqual([]);
  });
}

test("a held reply preserves mixed quiet and explicit mentions without automatic displacement on reload and send", async ({
  page,
}) => {
  const errors = watchPageErrors(page);
  await page.goto(
    "/tests/fixtures/mentions.html?recipient-sets&held-recipients&invocation&identity-names",
  );
  const input = page.getByRole("textbox");
  await expect(input).toHaveJSProperty("value", "@Other Honey ");
  await input.fill("");
  await input.pressSequentially("@Honey");
  await page.getByRole("option", { name: /^Honey\b/ }).click();
  await input.pressSequentially("Saved note for @.Other");
  await page
    .getByRole("option", { name: /Other Honey.*won't be notified/ })
    .click();
  await page.getByRole("button", { name: "Hold reply", exact: true }).click();
  await expect(input).toHaveJSProperty("value", "@Other Honey ");
  await input.press("End");
  await input.pressSequentially("Held note for @.Honey");
  await page
    .getByRole("option", { name: /^Honey\b.*won't be notified/ })
    .click();
  await page
    .getByRole("button", { name: "Confirm reply", exact: true })
    .click();
  await expect(input).toContainText("Saved note for @Other Honey");
  await expect(input).toContainText("Held note for @Honey");
  await page
    .getByRole("button", { name: "Reopen composer", exact: true })
    .click();
  const send = page.getByRole("button", { name: "Send message", exact: true });
  await expect(send).toBeEnabled();
  await send.click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          window.mentionFixture.publications.filter((e) => e.kind === 9).length,
      ),
    )
    .toBe(1);
  const sent = await page.evaluate(() => ({
    event: window.mentionFixture.publications.find((e) => e.kind === 9),
    first: window.mentionFixture.first,
    second: window.mentionFixture.second,
  }));
  // Automatic @Other Honey from the held composer never joined the notified p
  // tags; @Honey is notified (p only) and @Other Honey stays a quiet mention.
  expect(sent.event.tags.filter(([tag]) => tag === "p")).toEqual([
    ["p", sent.first],
  ]);
  expect(sent.event.tags.filter(([tag]) => tag === "mention")).toEqual([
    ["mention", sent.second],
  ]);
  expect(sent.event.content).toContain("Saved note for @Other Honey");
  expect(sent.event.content).toContain("Held note for @Honey");
  expect(errors.unexplained()).toEqual([]);
});

test("clearing a draft keeps recipient-set agents across reload, restores manual text on undo, and clears permanently on extra Backspace", async ({
  page,
}) => {
  const errors = watchPageErrors(page);
  await page.goto(
    "/tests/fixtures/mentions.html?test-controls&recipient-sets&identity-names&keep-identities",
  );
  const input = page.getByRole("textbox");
  await expect(input).toBeVisible();
  await page.getByRole("button", { name: "Load history", exact: true }).click();
  await expect(input).toHaveJSProperty("value", "@Honey @Other Honey ");
  await page.getByRole("button", { name: "Use contact", exact: true }).click();
  await expect(input).toHaveJSProperty("value", "@Honey ");

  // Typing then Ctrl/Cmd+A + Backspace keeps the default agent and saves
  // post-send empty so provider switches and reopen/reload still refresh it.
  await input.click();
  await input.press("End");
  await input.pressSequentially("Manual draft");
  await input.press("ControlOrMeta+a");
  await input.press("Backspace");
  await expect(input).toHaveJSProperty("value", "@Honey ");
  await input.blur();
  await expect
    .poll(() =>
      page.evaluate(() =>
        JSON.parse(
          localStorage.getItem('buzz-view.v1:["mentions-fixture","draft:c"]') ??
            "null",
        ),
      ),
    )
    .toEqual({ text: "", recipients: [], afterSend: true });
  await page
    .getByRole("button", { name: "Reopen composer", exact: true })
    .click();
  await expect(input).toHaveJSProperty("value", "@Honey ");
  await page
    .getByRole("button", { name: "Use latest message", exact: true })
    .click();
  await expect(input).toHaveJSProperty("value", "@Honey @Other Honey ");

  // Undo after clearing restores the manual draft and protects it across
  // provider switches and reload.
  await input.click();
  await input.press("End");
  await input.pressSequentially("Second draft");
  await input.press("ControlOrMeta+a");
  await input.press("Backspace");
  await expect(input).toHaveJSProperty("value", "@Honey @Other Honey ");
  await input.press("ControlOrMeta+z");
  await expect(input).toHaveJSProperty(
    "value",
    "@Honey @Other Honey Second draft",
  );
  await page.getByRole("button", { name: "Use contact", exact: true }).click();
  await expect(input).toHaveJSProperty(
    "value",
    "@Honey @Other Honey Second draft",
  );
  await page
    .getByRole("button", { name: "Reopen composer", exact: true })
    .click();
  await expect(input).toHaveJSProperty(
    "value",
    "@Honey @Other Honey Second draft",
  );

  // Clearing text then pressing Backspace once per kept agent saves a
  // deliberate manual clear that stays empty across reopen and full reload.
  await input.click();
  await input.press("ControlOrMeta+a");
  await input.press("Backspace");
  await expect(input).toHaveJSProperty("value", "@Honey @Other Honey ");
  await input.press("Backspace");
  await expect(input).toHaveJSProperty("value", "@Honey ");
  await input.press("Backspace");
  await expect(input).toHaveJSProperty("value", "");
  await input.blur();
  await expect
    .poll(() =>
      page.evaluate(() =>
        JSON.parse(
          localStorage.getItem('buzz-view.v1:["mentions-fixture","draft:c"]') ??
            "null",
        ),
      ),
    )
    .toMatchObject({ text: "", recipients: [] });
  expect(
    await page.evaluate(
      () =>
        "afterSend" in
        JSON.parse(
          localStorage.getItem('buzz-view.v1:["mentions-fixture","draft:c"]') ??
            "{}",
        ),
    ),
  ).toBe(false);
  await page.reload();
  await expect(input).toHaveJSProperty("value", "");
  await page.getByRole("button", { name: "Load history", exact: true }).click();
  await page.getByRole("button", { name: "Use contact", exact: true }).click();
  await expect(input).toHaveJSProperty("value", "");
  expect(errors.unexplained()).toEqual([]);
});

test("clearing a draft keeps explicit picks, clears quiet mentions with prose, and restores both on undo and reload", async ({
  page,
}) => {
  const errors = watchPageErrors(page);
  await page.goto(
    "/tests/fixtures/mentions.html?test-controls&recipient-sets&identity-names",
  );
  const input = page.getByRole("textbox");
  await expect(input).toBeVisible();
  await page.getByRole("button", { name: "Use contact", exact: true }).click();
  await expect(input).toHaveJSProperty("value", "@Honey ");

  // Replace the automatic contact tag with an explicit pick plus a quiet mention.
  await input.click();
  await input.press("ControlOrMeta+a");
  await input.press("Backspace");
  await expect(input).toHaveJSProperty("value", "");
  await input.pressSequentially("@Honey");
  await page.getByRole("option", { name: /^Honey\b/ }).click();
  await input.pressSequentially("note for @.Other");
  await page
    .getByRole("option", { name: /Other Honey.*won't be notified/ })
    .click();
  await expect(input).toHaveJSProperty(
    "value",
    "@Honey note for @Other Honey ",
  );

  // Clearing keeps the explicit leading agent as a saved draft (surviving
  // provider switch and reopen), and Undo restores the quiet mention and prose.
  await input.press("ControlOrMeta+a");
  await input.press("Backspace");
  await expect(input).toHaveJSProperty("value", "@Honey ");
  await page
    .getByRole("button", { name: "No recipients", exact: true })
    .click();
  await expect(input).toHaveJSProperty("value", "@Honey ");
  await input.press("ControlOrMeta+z");
  await expect(input).toHaveJSProperty(
    "value",
    "@Honey note for @Other Honey ",
  );
  await input.blur();
  await expect
    .poll(() =>
      page.evaluate(() =>
        JSON.parse(
          localStorage.getItem('buzz-view.v1:["mentions-fixture","draft:c"]') ??
            "null",
        ),
      ),
    )
    .toMatchObject({ text: "@Honey note for @Other Honey " });
  await page
    .getByRole("button", { name: "Reopen composer", exact: true })
    .click();
  await expect(input).toHaveJSProperty(
    "value",
    "@Honey note for @Other Honey ",
  );
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => window.mentionFixture.publications.length))
    .toBe(1);
  const sent = await page.evaluate(() => ({
    event: window.mentionFixture.publications[0],
    first: window.mentionFixture.first,
    second: window.mentionFixture.second,
  }));
  expect(sent.event.tags.filter(([tag]) => tag === "p")).toEqual([
    ["p", sent.first],
  ]);
  expect(sent.event.tags.filter(([tag]) => tag === "mention")).toEqual([
    ["mention", sent.second],
  ]);

  // A draft starting with a quiet mention clears completely and undoes cleanly.
  await page
    .getByRole("button", { name: "No recipients", exact: true })
    .click();
  await input.click();
  await input.press("ControlOrMeta+a");
  await input.press("Backspace");
  await expect(input).toHaveJSProperty("value", "");
  await input.pressSequentially("@.Honey");
  await page
    .getByRole("option", { name: /^Honey\b.*won't be notified/ })
    .click();
  await input.pressSequentially("fyi");
  await expect(input).toHaveJSProperty("value", "@Honey fyi");
  await input.press("ControlOrMeta+a");
  await input.press("Backspace");
  await expect(input).toHaveJSProperty("value", "");
  await input.press("ControlOrMeta+z");
  await expect(input).toHaveJSProperty("value", "@Honey fyi");
  expect(errors.unexplained()).toEqual([]);
});

test("a reload with the same people keeps a saved draft's recipients, and refreshes them again once it is sent", async ({
  page,
}) => {
  const errors = watchPageErrors(page);
  await page.goto(
    "/tests/fixtures/mentions.html?test-controls&recipient-sets&identity-names&keep-identities",
  );
  const input = page.getByRole("textbox");
  const press = (name) =>
    page.getByRole("button", { name, exact: true }).click();
  const people = () =>
    page.evaluate(() => [
      window.mentionFixture.first,
      window.mentionFixture.second,
    ]);
  await expect(input).toBeVisible();
  const before = await people();
  await press("Load history");
  await expect(input).toHaveJSProperty("value", "@Honey @Other Honey ");
  await input.click();
  await input.press("End");
  await input.pressSequentially("Saved before reload");
  await input.blur();
  await expect
    .poll(() =>
      page.evaluate(() =>
        localStorage.getItem('buzz-view.v1:["mentions-fixture","draft:c"]'),
      ),
    )
    .toContain("Saved before reload");

  await page.reload();
  const draft = "@Honey @Other Honey Saved before reload";
  await expect(input).toHaveJSProperty("value", draft);
  expect(await people()).toEqual(before);
  // Neither another answer nor late history touches the saved recipients.
  await press("Use contact");
  await press("Load history");
  await expect(input).toHaveJSProperty("value", draft);
  await press("Send message");
  await expect
    .poll(() =>
      page.evaluate(() =>
        window.mentionFixture.publications.map(({ tags }) =>
          tags.filter(([tag]) => tag === "p"),
        ),
      ),
    )
    .toEqual([before.map((key) => ["p", key])]);

  // The follow-up left after sending is not a manual clear, even reloaded.
  await expect
    .poll(() =>
      page.evaluate(() =>
        JSON.parse(
          localStorage.getItem('buzz-view.v1:["mentions-fixture","draft:c"]') ??
            "null",
        ),
      ),
    )
    .toEqual({ text: "", recipients: [], afterSend: true });
  await page.reload();
  await expect(input).toHaveJSProperty("value", "");
  await press("Use contact");
  await expect(input).toHaveJSProperty("value", "@Honey ");
  await press("Load history");
  await press("Use latest message");
  await expect(input).toHaveJSProperty("value", "@Honey @Other Honey ");
  expect(errors.unexplained()).toEqual([]);
});
