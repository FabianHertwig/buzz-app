import { expect, it } from "vitest";
import { askSourceDescription, askSources } from "./ask-sources";

it("keeps exact submitted conversation sources across metadata round trips", () => {
  const root = "a".repeat(64);
  const reply = "b".repeat(64);
  const link = `buzz://message?channel=example&id=${reply}&thread=${root}`;
  const origin = "https://community.example";
  const https = `${origin}/open/message?channel=example&id=${reply}&thread=${root}`;
  const description = askSourceDescription(
    `[Question](${https}) [Again](${https}) [Chat](buzz://channel/other)`,
    origin,
  );
  expect(askSources(description)).toEqual([
    { link, channelId: "example", messageId: reply, threadRootId: root },
    { link: "buzz://channel/other", channelId: "other" },
  ]);
  expect(
    askSources(
      askSourceDescription(`Explain ${origin}/open/channel/other`, origin),
    ),
  ).toEqual([{ link: "buzz://channel/other", channelId: "other" }]);
  expect(askSources(description?.replace("Post back", "Send back"))).toEqual(
    [],
  );
});

it("does not turn removed context, code, external links or malformed metadata into a source", () => {
  expect(
    askSourceDescription("Explain this without the removed context"),
  ).toBeUndefined();
  expect(
    askSourceDescription(
      "`buzz://channel/example` `https://community.example/open/channel/example` [Web](https://example.org/open/channel/elsewhere) [Bad](buzz://message?channel=x&id=bad)",
      "https://community.example",
    ),
  ).toBeUndefined();
  expect(
    askSources(
      "Ask about:\njavascript:alert(1)\n\nPost back there only when asked.",
    ),
  ).toEqual([]);
  expect(() =>
    askSourceDescription(
      Array.from(
        { length: 20 },
        (_, i) =>
          `[${i}](buzz://message?channel=example${i}&id=${"a".repeat(64)})`,
      ).join(" "),
    ),
  ).toThrow("Too many source links");
});
