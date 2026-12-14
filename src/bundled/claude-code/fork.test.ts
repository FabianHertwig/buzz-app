import { expect, it } from "vitest";
import { forkPoint } from "./fork";

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
const SENT = "d".repeat(64);
const prompt = (id: string, tag = "buzz-event") =>
  `<context>\nScope: channel\n</context>\n\n<${tag}>\n${JSON.stringify({ id, content: "hi" })}\n</${tag}>`;
const user = (uuid: string, content: unknown, more = {}) => ({
  type: "user",
  uuid,
  message: { role: "user", content },
  ...more,
});
const assistant = (uuid: string, content: unknown[], more = {}) => ({
  type: "assistant",
  uuid,
  message: { role: "assistant", content },
  ...more,
});
const file = [
  user("u1", prompt(A)),
  assistant("a1", [{ type: "tool_use", id: "t1", name: "mcp__buzz__send" }]),
  user("u2", [
    { type: "tool_result", tool_use_id: "t1", content: `sent ${SENT} · link` },
  ]),
  assistant("side", [{ type: "text", text: "subagent" }], {
    isSidechain: true,
  }),
  assistant("a2", [{ type: "text", text: "done" }]),
  user("meta", "<system-reminder>\nnote\n</system-reminder>", { isMeta: true }),
  user("u3", prompt(B)),
  assistant("a3", [{ type: "text", text: "working" }]),
  {
    type: "attachment",
    uuid: "q1",
    attachment: {
      type: "queued_command",
      prompt: prompt(C, "new-message-arrived-while-you-were-working"),
    },
  },
  assistant("a4", [{ type: "text", text: "both done" }]),
]
  .map((entry) => JSON.stringify(entry))
  .join("\n");

it("cuts a session at the end of the turn a message began, steered or was posted in", () => {
  // The message that began the first turn, and the reply posted in it.
  expect(forkPoint(file, A)).toBe("a2");
  expect(forkPoint(file, SENT)).toBe("a2");
  // The latest turn, by its opening message and by a steer within it.
  expect(forkPoint(file, B)).toBe("a4");
  expect(forkPoint(file, C)).toBe("a4");
  expect(forkPoint(file, "e".repeat(64))).toBeUndefined();
  // A turn with no reply yet has nothing to end at.
  expect(
    forkPoint(`${file}\n${JSON.stringify(user("u4", prompt(SENT)))}`, SENT),
  ).toBe("a2");
  expect(
    forkPoint(
      `${file}\n${JSON.stringify(user("u4", prompt("f".repeat(64))))}`,
      "f".repeat(64),
    ),
  ).toBeUndefined();
});
