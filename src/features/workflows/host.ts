import { ReadError } from "../relay/errors.ts";
import type { WorkflowRunCursor } from "./types.ts";

/** The relay's 404 for a run read. It answers that both for a workflow that
 * does not exist and for one the caller may not read, so a host reports the
 * status alone and nobody downstream can give a reason. */
export class WorkflowNotFound extends ReadError {
  constructor(message: string, retryAfterMs?: number) {
    super("unavailable", message, 404, retryAfterMs);
    this.name = "WorkflowNotFound";
  }
}

/** Host-owned authenticated reads on the captured relay principal/admission lane. */
export interface WorkflowHost {
  runs(
    id: string,
    cursor: WorkflowRunCursor | undefined,
    signal: AbortSignal,
  ): Promise<unknown>;
}
