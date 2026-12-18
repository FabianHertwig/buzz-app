import type { VerifiedEvent } from "nostr-tools";
import { publicationRefusal } from "../developer/traffic.ts";
import { eventDto } from "./events.ts";
import {
  isCatalogKind,
  MAX_EVENT_BYTES as CATALOG_EVENT_BYTES,
} from "../agents/catalog-envelope.ts";
import { CANVAS_FRAME_BYTES } from "../channel-templates/canvas-limits.ts";
import { ARTIFACT_MAX_FRAME_BYTES } from "./artifact-event-limits.ts";
import { ARTIFACT_REVISION_KIND } from "./artifact-sync-filter.ts";

/** False means proven non-delivery, not merely a negative or missing OK.
 * `refusal` is the log-safe summary; `reason` is the relay's own bounded text
 * for a proven refusal, for the client only and never for logs. */
export class SocketRequestError extends Error {
  constructor(
    message: string,
    readonly sent: boolean,
    readonly refusal?: string,
    readonly reason?: string,
  ) {
    super(message);
  }
}
type PublicationOutcome =
  | "ok"
  | "timeout"
  | "aborted"
  | "rate_limited"
  | "network";
type Publication = {
  event: VerifiedEvent;
  sent: boolean;
  /** Checked at dispatch: false holds the publication queued. */
  ready?: (() => boolean) | undefined;
  finish(receipt?: string, error?: Error, outcome?: PublicationOutcome): void;
};
/** Correlation only. The live owner supplies auth, socket, cooldown and recovery;
 * the existing outbox owns retry. Never replay publications on reconnect. */
export function createSocketPublications(
  wake: () => void,
  settled?: (id: string, outcome: PublicationOutcome) => void,
) {
  const pending = new Map<string, Publication>();
  return {
    async publish(
      input: VerifiedEvent,
      signal: AbortSignal,
      ready?: () => boolean,
    ): Promise<string> {
      if (signal.aborted)
        throw new SocketRequestError("Publication cancelled", false);
      const event = eventDto(input);
      if (pending.has(event.id))
        throw new SocketRequestError("Publication already in flight", false);
      if (pending.size >= (event.kind === ARTIFACT_REVISION_KIND ? 30 : 32))
        throw new SocketRequestError("Publication capacity reached", false);
      // Large record kinds have their own bounds within the relay frame limit.
      const frame =
        event.kind === ARTIFACT_REVISION_KIND
          ? ARTIFACT_MAX_FRAME_BYTES
          : isCatalogKind(event.kind)
            ? CATALOG_EVENT_BYTES
            : event.kind === 40100
              ? CANVAS_FRAME_BYTES
              : 65536;
      if (
        new TextEncoder().encode(JSON.stringify(["EVENT", event])).length >
        frame
      )
        throw new SocketRequestError("Publication exceeds frame limit", false);
      return new Promise((resolve, reject) => {
        const abort = () =>
          job.finish(
            undefined,
            new SocketRequestError("Publication cancelled", job.sent),
            "aborted",
          );
        // Includes time queued before authentication or shared quota admission.
        const timer = setTimeout(
          () =>
            job.finish(
              undefined,
              new SocketRequestError("Publication timed out", job.sent),
              "timeout",
            ),
          10000,
        );
        const job: Publication = {
          event,
          sent: false,
          ready,
          finish(receipt, error, outcome = error ? "network" : "ok") {
            if (pending.get(event.id) !== job) return;
            pending.delete(event.id);
            clearTimeout(timer);
            signal.removeEventListener("abort", abort);
            if (job.sent) settled?.(event.id, outcome);
            if (error) reject(error);
            else resolve(receipt ?? "");
            wake();
          },
        };
        pending.set(event.id, job);
        signal.addEventListener("abort", abort, { once: true });
        wake();
      });
    },
    next() {
      const jobs = [...pending.values()].filter(
        (job) => job.sent || !job.ready || job.ready(),
      );
      const sent = jobs.filter((job) => job.sent);
      if (sent.length >= 3) return;
      // Keep one in-flight slot available for conversation events under artifact load.
      return (
        jobs.find(
          (job) => !job.sent && job.event.kind !== ARTIFACT_REVISION_KIND,
        ) ??
        (sent.filter((job) => job.event.kind === ARTIFACT_REVISION_KIND)
          .length < 2
          ? jobs.find((job) => !job.sent)
          : undefined)
      );
    },
    dispatch(job: Publication, send: (frame: unknown[]) => void) {
      if (pending.get(job.event.id) !== job) return;
      job.sent = true; // A throwing send cannot prove no bytes left the process.
      try {
        send(["EVENT", job.event]);
      } catch {
        job.finish(
          undefined,
          new SocketRequestError("Socket send interrupted", true),
        );
      }
    },
    receive(data: unknown[]): boolean {
      if (data[0] !== "OK" || typeof data[1] !== "string") return false;
      const job = pending.get(data[1]);
      if (!job?.sent) return false;
      if (
        data.length !== 4 ||
        typeof data[2] !== "boolean" ||
        typeof data[3] !== "string" ||
        new TextEncoder().encode(data[3]).length > 16384
      )
        job.finish(
          undefined,
          new SocketRequestError("Invalid publication receipt", true),
        );
      else if (data[2]) job.finish(data[3]);
      else {
        // Relay internal errors can follow command side effects. Unknown prefixes
        // are conservative too; only documented admission/validation refusals prove rejection.
        const rejected =
          /^(invalid|blocked|restricted|auth-required|rate-limited):/.test(
            data[3],
          ) ||
          // Buzz workflow CAS/authority and Canvas/artifact CAS refusals precede
          // domain mutation.
          ([30620, 46020].includes(job.event.kind) &&
            /^(conflict|forbidden):/.test(data[3])) ||
          ([40100, ARTIFACT_REVISION_KIND].includes(job.event.kind) &&
            data[3].startsWith("conflict:"));
        job.finish(
          undefined,
          new SocketRequestError(
            "Relay publication not confirmed",
            !rejected,
            publicationRefusal(data[3]),
            rejected ? data[3] : undefined,
          ),
          data[3].startsWith("rate-limited:") ? "rate_limited" : "network",
        );
      }
      return true;
    },
    clear() {
      for (const job of [...pending.values()])
        job.finish(
          undefined,
          new SocketRequestError("Socket connection interrupted", job.sent),
        );
    },
  };
}
