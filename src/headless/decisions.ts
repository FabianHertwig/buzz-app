// Jev on the host: TypeSafe with the operator's server-only key, for the one
// community this host serves. The same request and answer shapes as the
// desktop's native TypeSafe adapter (src-tauri/src/decisions.rs); the
// decisions service owns routing, the deadline and the answer checks.
import type { Context } from "@deepseek-ai/cordis";
import {
  communityKey,
  DecisionsService,
  type DecisionAnswer,
  type DecisionProvider,
  type DecisionReply,
  type DecisionRequest,
} from "../features/decisions/service";
import { bundledOwner } from "../plugins/provenance";

const ENDPOINT = "https://api.typesafe.ai/v1/systemone";
/** TypeSafe answers only on this model, as the desktop pins it. */
export const JEV_MODEL = "jev-1.13.0";
const INPUT_LIMIT = 128 * 1024;
const RESPONSE_LIMIT = 64 * 1024;
const MAX_IN_FLIGHT = 16;

type Wire = Record<string, unknown>;
const object = (value: unknown): value is Wire =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** TypeSafe's `/v1/systemone` body: each question's `type` and `criteria`. */
function encode(request: DecisionRequest) {
  const questions = Object.fromEntries(
    Object.entries(request.questions).map(([name, q]) => [
      name,
      q.type === "yes_no"
        ? { type: "noul", instructions: q.instructions }
        : {
            type: q.type,
            instructions: q.instructions,
            criteria: q.type === "choice" ? q.options : q.levels,
          },
    ]),
  );
  return JSON.stringify({ state: request.state, model: JEV_MODEL, questions });
}

const unit = (p: unknown) => typeof p === "number" && p >= 0 && p <= 1;
/** Probabilities as a map, from a map or a list of `{<key>, probability}`,
 * or undefined when any entry is malformed. */
function probabilities(value: unknown, key: string) {
  if (value === undefined || value === null) return {};
  const entries = Array.isArray(value)
    ? value.map((entry: unknown) => {
        const name = object(entry) ? entry[key] : undefined;
        return [
          typeof name === "string" || typeof name === "number"
            ? String(name)
            : undefined,
          object(entry) ? entry.probability : undefined,
        ] as const;
      })
    : object(value)
      ? Object.entries(value)
      : [[undefined, undefined] as const];
  const map: Record<string, number> = Object.create(null);
  for (const [name, p] of entries) {
    if (name === undefined || !unit(p) || name in map) return undefined;
    map[name] = p as number;
  }
  return map;
}

/** The answers in the service's shape; it checks every value. */
function decode(request: DecisionRequest, reply: unknown): DecisionReply {
  const invalid = { outcome: "failed", reason: "invalid_response" } as const;
  if (!object(reply) || reply.model !== JEV_MODEL || !object(reply.answers))
    return invalid;
  const answers: Record<string, DecisionAnswer> = {};
  for (const [name, question] of Object.entries(request.questions)) {
    const given = reply.answers[name];
    const kind = question.type === "yes_no" ? "noul" : question.type;
    if (!object(given) || given.type !== kind) return invalid;
    const p =
      question.type === "yes_no"
        ? {}
        : probabilities(
            given.probabilities,
            question.type === "choice" ? "value" : "level",
          );
    if (!p) return invalid;
    answers[name] = (
      question.type === "yes_no"
        ? { type: "yes_no", probability: given.noul }
        : {
            type: question.type,
            [question.type]: given[question.type],
            confidence: given.confidence,
            probabilities: p,
          }
    ) as DecisionAnswer;
  }
  return { outcome: "answered", model: JEV_MODEL, answers };
}

/** Reads at most `RESPONSE_LIMIT` bytes of the body, or undefined. */
async function limited(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > RESPONSE_LIMIT) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The TypeSafe provider answering only for `relay`'s community, with `key`. */
export function hostTypeSafe(
  key: string,
  relay: string,
  post: typeof fetch = fetch,
): DecisionProvider {
  const home = communityKey(relay);
  let inFlight = 0;
  const waiting: (() => void)[] = [];
  const slot = async () => {
    while (inFlight >= MAX_IN_FLIGHT)
      await new Promise<void>((free) => waiting.push(free));
    inFlight++;
    return () => {
      inFlight--;
      waiting.shift()?.();
    };
  };
  const ours = (community?: string) =>
    home !== undefined && communityKey(community) === home;
  return Object.freeze({
    id: "typesafe",
    label: "TypeSafe",
    description: "Uses the server's BUZZ_TYPESAFE_API_KEY.",
    status: (community) => (ours(community) ? "ready" : "needs-setup"),
    subscribe: () => () => {},
    offered: ours,
    async decide(request, { signal }) {
      if (!ours(request.community))
        return { outcome: "failed", reason: "missing_credentials" };
      const body = encode(request);
      if (Buffer.byteLength(body) > INPUT_LIMIT)
        return { outcome: "failed", reason: "input_limit" };
      const release = await slot();
      try {
        if (signal.aborted) return { outcome: "failed", reason: "cancelled" };
        const response = await post(ENDPOINT, {
          method: "POST",
          headers: {
            authorization: `Bearer ${key}`,
            "content-type": "application/json",
            accept: "application/json",
          },
          body,
          redirect: "manual",
          signal,
        });
        if (response.status !== 200) {
          // An unread body holds its connection open past this slot.
          await response.body?.cancel().catch(() => {});
          const status = response.status;
          return {
            outcome: "failed",
            reason:
              status === 401 ||
              status === 403 ||
              (status >= 300 && status < 400)
                ? "unauthorized"
                : status === 400 || status === 422
                  ? "invalid_request"
                  : "service_error",
          };
        }
        const text = await limited(response);
        if (text === undefined)
          return { outcome: "failed", reason: "invalid_response" };
        let reply: unknown;
        try {
          reply = JSON.parse(text);
        } catch {
          return { outcome: "failed", reason: "invalid_response" };
        }
        return decode(request, reply);
      } catch {
        return {
          outcome: "failed",
          reason: signal.aborted ? "cancelled" : "service_error",
        };
      } finally {
        release();
      }
    },
  });
}

/** The decisions service with Jev for `relay`, when the operator set
 * `BUZZ_TYPESAFE_API_KEY`; otherwise undefined, and classifiers let matching
 * input through. The variable is read once, then removed from this process's
 * environment; harness environments drop every `BUZZ_` variable as well. */
export function hostDecisions(
  ctx: Context,
  relay: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  const key = env.BUZZ_TYPESAFE_API_KEY?.trim();
  delete env.BUZZ_TYPESAFE_API_KEY;
  if (!key) return undefined;
  const decisions = new DecisionsService(ctx, undefined);
  ctx
    .extend({ pluginOwner: bundledOwner({ id: "buzz.typesafe" }) } as never)
    .plugin({
      name: "buzz.typesafe",
      inject: ["decisions"],
      apply: (scope: Context) =>
        scope.decisions.registerProvider(hostTypeSafe(key, relay)),
    });
  return decisions;
}
