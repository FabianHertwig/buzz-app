import { publicationRefusal } from "../developer/traffic";
import { readApiFailure } from "./http-admission";
import { PublishNotSent, PublishRejected } from "./outbox";

const REFUSAL_STATUSES = [400, 401, 403, 404, 413, 422];
/** NIP-01 machine-readable prefixes: the shape of a relay's own refusal. */
const NIP01_PREFIX =
  /^(invalid|blocked|restricted|error|pow|duplicate|rate-limited|conflict|auth-required):\s*/;
/** Prefixes writers match on, so the text is shown as sent. */
const KEPT_PREFIXES = new Set(["rate-limited", "conflict", "auth-required"]);

/** The relay's own `{error}` text for a refused write. Admission otherwise
 * reduces every upstream body to a status summary, so a signed publish asks
 * it to keep this one, bounded by `readApiFailure`. A gateway or VPN edge
 * can answer the same statuses with JSON `{error}`, so only relay-shaped
 * text (a NIP-01 prefix) is kept. The prefix is a shape, not proof of origin. */
export const refusalText = (body: unknown, status: number) => {
  const { error, sent } =
    (body as { error?: unknown; sent?: unknown } | null) ?? {};
  if (typeof error !== "string") return;
  if (
    (status === 429 || status === 503) &&
    sent === false &&
    error.startsWith("rate-limited:")
  )
    return publicationRefusal(error);
  return REFUSAL_STATUSES.includes(status) && NIP01_PREFIX.test(error)
    ? error
    : undefined;
};

/** The display text for an HTTP refusal: the relay's own words without their
 * NIP-01 machine prefix. `reason` keeps the raw text for classification. Text
 * with a prefix writers match on (`conflict:`, `rate-limited:`) is shown as
 * sent. Text without a prefix is not relay-shaped, so the status summary stays. */
function refusalMessage(status: number, reason: string | undefined) {
  const prefix = reason ? NIP01_PREFIX.exec(reason) : null;
  if (!reason || !prefix) return `Relay rejected the message (${status})`;
  if (KEPT_PREFIXES.has(prefix[1] ?? "")) return reason.trim();
  const text = reason.slice(prefix[0].length).trim();
  if (!text) return `Relay rejected the message (${status})`;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Bound command receipt bytes before parsing or retaining secret-bearing text. */
export async function readReceiptText(response: Response): Promise<string> {
  if (!response.body) throw new Error("Relay delivery receipt body missing");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > 16 * 1024)
        throw new Error("Relay delivery receipt exceeds the size limit");
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** A transport failure is an unknown outcome; only a definitive rejection is a failed write. */
export async function acceptPublish(response: Response, id: string) {
  if (!response.ok) {
    // The relay answers 409 only for a compare-and-set refusal before mutation,
    // and the broker relays the socket's equivalent the same way. The fixed
    // prefix tells the writer to reload and reconcile rather than retry.
    if (response.status === 409)
      throw new PublishRejected(
        "conflict: the relay state changed; reload before writing again",
      );
    if (REFUSAL_STATUSES.includes(response.status)) {
      // Keep the relay's bounded `{error}` text for writers that classify it.
      let reason: string | undefined;
      await readApiFailure(response, (value) => {
        const error = (value as { error?: unknown } | null)?.error;
        if (typeof error === "string") reason = error;
        return undefined;
      });
      throw new PublishRejected(
        refusalMessage(response.status, reason),
        reason,
      );
    }
    // Only proven non-delivery is safe to mark failed. Socket quota reasons are
    // display-only: keep them distinct from HTTP API quota/cooldown ownership.
    const body = await readApiFailure(response, (value) => {
      if (!value || typeof value !== "object") return;
      const failure = value as { sent?: unknown; error?: unknown };
      if (
        failure.sent === false &&
        typeof failure.error === "string" &&
        failure.error.startsWith("rate-limited:")
      )
        return publicationRefusal(failure.error);
    });
    if (body.sent === false || body.quota === "api")
      throw new PublishNotSent(body.error);
    throw new Error(
      `Relay delivery could not be confirmed (${response.status})`,
    );
  }
  const text = await readReceiptText(response);
  const result = JSON.parse(text) as {
    accepted?: unknown;
    event_id?: unknown;
    message?: unknown;
  };
  if (result.event_id !== id || typeof result.accepted !== "boolean")
    throw new Error("Relay returned an invalid delivery receipt");
  if (!result.accepted) {
    const message =
      typeof result.message === "string"
        ? result.message
        : "Relay rejected the message";
    // NIP-01: a rate limit asks the client to wait, not to give up.
    throw message.startsWith("rate-limited:")
      ? new PublishNotSent(message)
      : new PublishRejected(message);
  }
  return typeof result.message === "string" ? result.message : "";
}
