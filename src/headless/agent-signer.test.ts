// @vitest-environment node
import { generateSecretKey, verifyEvent } from "nostr-tools/pure";
import { expect, it } from "vitest";
import { agentSigner } from "./agent-signer";

const auth = ["auth", "a".repeat(64), "", "b".repeat(128)];
const template = (kind: number) => ({
  kind,
  content: "",
  created_at: 1,
  tags: [["auth", "forged"]],
});

it("test_stored_and_nip42_events_carry_only_the_owner_tag", async () => {
  const signer = agentSigner(generateSecretKey(), auth);
  for (const kind of [9, 22242, 30177]) {
    const event = await signer.signEvent(template(kind));
    expect(verifyEvent(event)).toBe(true);
    expect(event.tags).toEqual([auth]);
  }
  expect((await signer.signEvent(template(20001))).tags).toEqual([]);
});

it("test_request_sends_a_nip98_proof_by_the_agent", async () => {
  const secret = generateSecretKey();
  let sent: RequestInit | undefined;
  const signer = agentSigner(secret, auth, async (_url, init) => {
    sent = init;
    return new Response("{}");
  });
  await signer.request("https://relay.example/query", "[]");
  const headers = sent?.headers as Record<string, string>;
  const proof = JSON.parse(
    Buffer.from(headers.authorization?.slice(6) ?? "", "base64").toString(),
  );
  expect(proof.kind).toBe(27235);
  expect(proof.pubkey).toBe(await signer.getPublicKey());
  expect(headers["x-auth-tag"]).toBe(JSON.stringify(auth));
  const [verified] = await signer.verifySignatures([proof]);
  expect(verified).toBe(true);
});
