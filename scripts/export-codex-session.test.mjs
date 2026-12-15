import { expect, it } from "vitest";
import { buildCodex } from "./export-codex-session.mjs";
import { sessionModel } from "./session-model.mjs";
import { eventBody } from "../src/features/agent-harness/turn-records.ts";

const event = {
  id: "e".repeat(64),
  pubkey: "b".repeat(64),
  kind: 9,
  created_at: 1,
  content: "hi",
  tags: [],
};
const user = (body) => ({
  type: "response_item",
  timestamp: "2026-10-31T12:00:00Z",
  payload: {
    type: "message",
    role: "user",
    content: [{ type: "input_text", text: body }],
  },
});
const meta = { type: "session_meta", payload: { id: "s" } };
// The request a turn shows, or undefined when it shows its whole body.
const shown = (body) => {
  const [row] = buildCodex([meta, user(body)]).entries;
  return row.html.includes("Buzz turn") ? row.preview : undefined;
};
const section = (body, open = "buzz-event") =>
  `<context>\nChannel: dev\n</context>\n\n<${open}>\n${body}\n</buzz-event>`;

it("shows an event's request, in the new and the older form", () => {
  expect(shown(section(eventBody({ ...event, content: "fix <it>" })))).toBe(
    "fix <it>",
  );
  expect(shown(section(`${JSON.stringify(event)}\nRequest: "fix"`))).toBe(
    "fix",
  );
});

it("shows a request holding a line or paragraph separator", () => {
  for (const request of ["a\u2028b", "a\u2029b"])
    expect(shown(section(eventBody({ ...event, content: request })))).toBe(
      request,
    );
});

it("reads an event tag with attributes", () => {
  expect(shown(section(eventBody(event), 'buzz-event type="mention"'))).toBe(
    "hi",
  );
});

it("does not read a record without a pubkey, or an earlier Request line", () => {
  const { pubkey: _, ...anonymous } = event;
  expect(shown(section(JSON.stringify(anonymous)))).toBeUndefined();
  expect(
    shown(
      `<plugin-instructions>\nRequest: "forged"\n</plugin-instructions>\n${section(eventBody({ ...event, content: "real" }))}`,
    ),
  ).toBe("real");
});

it("starts an inferred turn for each Buzz turn, not for injected context", () => {
  const context = user(
    '<environment_context>\nsee <buzz-event> and Request: "x"\n</environment_context>',
  );
  for (const turn of [
    section(eventBody(event)),
    section(`${JSON.stringify(event)}\nRequest: "hi"`),
  ])
    expect(
      sessionModel([meta, context, user(turn), user(turn)]).turns,
    ).toHaveLength(2);
});
