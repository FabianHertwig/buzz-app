import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { finalizeEvent, getPublicKey } from "nostr-tools";
import { policyRelay } from "../browser/policy-relay.mjs";

test("outbound ephemeral fanout drops without subscribers while inbound injection stays strict", () => {
  const report = { unexpected: [] };
  const relay = policyRelay({ report });
  const event = { kind: 20002, content: "", tags: [["h", "alpha"]] };
  assert.doesNotThrow(() =>
    relay.publish("primary", event, { requireSubscriber: false }),
  );
  assert.throws(
    () => relay.publish("primary", event),
    /explicit production channel REQ/,
  );
  const socket = relay.socket("wss://primary.test");
  socket.routes.set("typing", [{ kinds: [20002], "#h": ["alpha"] }]);
  relay.publish("primary", event, { requireSubscriber: false });
  assert.deepEqual(report.wireFrames, [["EVENT", "typing", event]]);
  socket.close();
  assert.doesNotThrow(() =>
    relay.publish("primary", event, { requireSubscriber: false }),
  );
  assert.throws(
    () => relay.publish("primary", event),
    /explicit production channel REQ/,
  );
  assert.equal(report.wireFrames.length, 1);
});

test("publication receipts survive page closure and match over HTTP and WebSocket", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const report = { unexpected: [] };
  const accepted = [];
  const key = new Uint8Array(32).fill(1);
  const message =
    'response:{"channel_id":"11111111-1111-4111-8111-111111111111"}';
  const relay = policyRelay({
    report,
    viewer: getPublicKey(key),
    acceptPublication(community, event) {
      accepted.push(event);
      relay.publish(community, event);
      return message;
    },
  });
  const event = {
    id: "reaction",
    kind: 7,
    content: "+",
    tags: [["h", "alpha"]],
  };
  const socket = relay.socket("wss://primary.test");
  socket.authenticated = true;
  socket.send(JSON.stringify(["EVENT", event]));
  socket.close(); // The page closes before the acceptance timer fires.
  t.mock.timers.tick(0);
  assert.deepEqual(accepted, [event]);
  assert.deepEqual(report.unexpected, []);
  assert.deepEqual(report.wireFrames.at(-1), ["OK", event.id, true, message]);
  // With a socket still open in the community, delivery is checked as before.
  const open = relay.socket("wss://primary.test");
  open.authenticated = true;
  open.send(JSON.stringify(["EVENT", event]));
  assert.throws(() => t.mock.timers.tick(0), /explicit production channel REQ/);
  assert.equal(accepted.length, 2);
  open.routes.set("reactions", [{ kinds: [7], "#h": ["alpha"] }]);
  const url = "https://primary.test/events";
  const body = JSON.stringify(event);
  const auth = finalizeEvent(
    {
      kind: 27235,
      created_at: Math.floor(Date.now() / 1000),
      content: "",
      tags: [
        ["u", url],
        ["payload", createHash("sha256").update(body).digest("hex")],
      ],
    },
    key,
  );
  const response = await relay.fetch(url, {
    body,
    headers: {
      Authorization: `Nostr ${Buffer.from(JSON.stringify(auth)).toString("base64")}`,
    },
  });
  assert.deepEqual(await response.json(), {
    accepted: true,
    event_id: event.id,
    message,
  });
  // Outside an acceptance, publish stays strict even with no socket open.
  open.close();
  assert.throws(
    () => relay.publish("primary", event),
    /explicit production channel REQ/,
  );
});
