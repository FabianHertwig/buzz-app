import { Context } from "@deepseek-ai/cordis";
import { expect, it, vi } from "vitest";
import {
  type DecisionRequest,
  DecisionsService,
} from "../features/decisions/service";
import { hostDecisions, hostTypeSafe, JEV_MODEL } from "./decisions";
import { toolEnv } from "./node-host";

const relay = "wss://relay.example.com";
const request: DecisionRequest = {
  state: "Can you review my PR?",
  community: relay,
  questions: {
    relevant: { type: "yes_no", instructions: "Is this a review request?" },
    kind: {
      type: "choice",
      instructions: "What kind?",
      options: { review: "asks for review", other: "anything else" },
    },
    urgency: {
      type: "score",
      instructions: "How urgent?",
      levels: ["low", "high"],
    },
  },
};
const answered = {
  model: JEV_MODEL,
  answers: {
    relevant: { type: "noul", noul: 0.9 },
    kind: {
      type: "choice",
      choice: "review",
      confidence: 0.8,
      probabilities: [
        { value: "review", probability: 0.8 },
        { value: "other", probability: 0.2 },
      ],
    },
    urgency: {
      type: "score",
      score: 1,
      confidence: 0.7,
      probabilities: { "1": 0.7 },
    },
  },
};
/** A root whose plugins are all active, as the host's is. */
const root = () => {
  const ctx = new Context();
  ctx.provide("pluginStatus", {
    isActive: () => true,
    subscribe: () => () => {},
  });
  return ctx;
};
const reply = (body: unknown, status = 200) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
  });

/** The decisions service with the host's TypeSafe over `post`. */
async function service(
  post: typeof fetch,
  setTimer?: (run: () => void, ms: number) => () => void,
) {
  const ctx = root();
  const decisions = new DecisionsService(ctx, undefined, setTimer);
  await ctx
    .extend({ pluginOwner: { id: "buzz.typesafe", revision: "one" } } as never)
    .plugin((scope: Context) =>
      scope.decisions.registerProvider(hostTypeSafe("secret", relay, post)),
    )
    .await();
  return decisions;
}

it("test_no_key_leaves_decisions_off", () => {
  const env: NodeJS.ProcessEnv = { BUZZ_TYPESAFE_API_KEY: "  " };
  expect(hostDecisions(root(), relay, env)).toBeUndefined();
  expect(env).toEqual({});
});

it("test_key_is_removed_and_never_reaches_a_harness", () => {
  const env: NodeJS.ProcessEnv = {
    BUZZ_TYPESAFE_API_KEY: "secret",
    PATH: "/bin",
  };
  expect(hostDecisions(root(), relay, env)).toBeInstanceOf(DecisionsService);
  expect(env.BUZZ_TYPESAFE_API_KEY).toBeUndefined();
  // Even had it stayed, a harness's environment drops every BUZZ_ variable.
  expect(
    toolEnv("goose", { BUZZ_TYPESAFE_API_KEY: "secret", PATH: "/bin" }),
  ).not.toHaveProperty("BUZZ_TYPESAFE_API_KEY");
});

it("test_valid_answers_are_sent_pinned_and_converted", async () => {
  const post = vi.fn(async () => reply(answered));
  const result = await (await service(post as never)).decide(request);
  expect(result).toMatchObject({
    outcome: "answered",
    backend: "buzz.typesafe/typesafe",
    model: JEV_MODEL,
    answers: {
      relevant: { type: "yes_no", probability: 0.9 },
      kind: {
        type: "choice",
        choice: "review",
        probabilities: { review: 0.8, other: 0.2 },
      },
      urgency: { type: "score", score: 1, probabilities: { "1": 0.7 } },
    },
  });
  const [url, init] = post.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe("https://api.typesafe.ai/v1/systemone");
  expect((init.headers as Record<string, string>).authorization).toBe(
    "Bearer secret",
  );
  const body = JSON.parse(init.body as string);
  expect(body.model).toBe(JEV_MODEL);
  expect(body.questions.relevant).toEqual({
    type: "noul",
    instructions: "Is this a review request?",
  });
  expect(body.questions.urgency.criteria).toEqual(["low", "high"]);
});

it("test_another_community_is_never_sent", async () => {
  const post = vi.fn(async () => reply(answered));
  const decisions = await service(post as never);
  expect(decisions.status("wss://other.example.com")).not.toBe("ready");
  const result = await decisions.decide({
    ...request,
    community: "wss://other.example.com",
  });
  expect(result.outcome).toBe("failed");
  expect(post).not.toHaveBeenCalled();
});

it.each([
  ["another model", reply({ ...answered, model: "other" })],
  [
    "a missing answer",
    reply({
      model: JEV_MODEL,
      answers: { relevant: answered.answers.relevant },
    }),
  ],
  [
    "a wrong type",
    reply({
      ...answered,
      answers: { ...answered.answers, relevant: { type: "choice" } },
    }),
  ],
  [
    "an unknown choice",
    reply({
      ...answered,
      answers: {
        ...answered.answers,
        kind: { ...answered.answers.kind, choice: "x" },
      },
    }),
  ],
  [
    "a probability out of range",
    reply({
      ...answered,
      answers: { ...answered.answers, relevant: { type: "noul", noul: 2 } },
    }),
  ],
  [
    "a duplicate probability, first out of range",
    reply({
      ...answered,
      answers: {
        ...answered.answers,
        kind: {
          ...answered.answers.kind,
          probabilities: [
            { value: "review", probability: 2 },
            { value: "review", probability: 0.7 },
          ],
        },
      },
    }),
  ],
  [
    "a probability with no key",
    reply({
      ...answered,
      answers: {
        ...answered.answers,
        kind: {
          ...answered.answers.kind,
          probabilities: [{ probability: 0.5 }],
        },
      },
    }),
  ],
  ["not JSON", reply("<html>")],
  ["an oversized body", reply("x".repeat(64 * 1024 + 1))],
])("test_malformed_response_with_%s_is_invalid", async (_, response) => {
  const result = await (await service((async () => response) as never)).decide(
    request,
  );
  expect(result).toMatchObject({
    outcome: "failed",
    reason: "invalid_response",
  });
});

it("test_refused_key_is_unauthorized", async () => {
  const result = await (
    await service((async () => reply("", 401)) as never)
  ).decide(request);
  expect(result).toMatchObject({ outcome: "failed", reason: "unauthorized" });
});

it("test_timeout_aborts_the_request", async () => {
  let aborted = false;
  const post = (async (_: string, init: RequestInit) =>
    new Promise((_, fail) =>
      init.signal?.addEventListener("abort", () => {
        aborted = true;
        fail(new Error("aborted"));
      }),
    )) as never;
  let expire = () => {};
  const decisions = await service(post, (run) => {
    expire = run;
    return () => {};
  });
  const pending = decisions.decide(request);
  await new Promise((done) => setTimeout(done));
  expire();
  expect(await pending).toMatchObject({ outcome: "failed", reason: "timeout" });
  expect(aborted).toBe(true);
});

it("test_error_response_body_is_cancelled_before_the_slot_frees", async () => {
  let cancelled = 0;
  const post = (async () =>
    new Response(
      new ReadableStream({
        pull: () => new Promise(() => {}),
        cancel: () => void cancelled++,
      }),
      { status: 429 },
    )) as never;
  const decisions = await service(post);
  for (let i = 0; i < 17; i++)
    expect(await decisions.decide(request)).toMatchObject({
      outcome: "failed",
      reason: "service_error",
    });
  expect(cancelled).toBe(17);
});

it("test_choice_named_like_an_object_property_is_answered", async () => {
  const asked: DecisionRequest = {
    state: "x",
    community: relay,
    questions: {
      kind: {
        type: "choice",
        instructions: "Which?",
        options: { constructor: "a", other: "b" },
      },
    },
  };
  const post = (async () =>
    reply({
      model: JEV_MODEL,
      answers: {
        kind: {
          type: "choice",
          choice: "constructor",
          confidence: 0.9,
          probabilities: [{ value: "constructor", probability: 0.9 }],
        },
      },
    })) as never;
  expect(await (await service(post)).decide(asked)).toMatchObject({
    outcome: "answered",
    answers: { kind: { choice: "constructor" } },
  });
});
