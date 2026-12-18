import type { EventTemplate } from "nostr-tools";
import { byteSize } from "./budget.ts";
import type { RelayEvent } from "./events.ts";

export const ARTIFACT_RELAY_CONTENT_BYTES = 256 * 1024;
export const ARTIFACT_MAX_FRAME_BYTES = 512 * 1024;
export const ARTIFACT_MAX_EVENT_BYTES = ARTIFACT_MAX_FRAME_BYTES - 16;
export const ARTIFACT_SAVE_LIMIT_ERROR =
  "This revision exceeds the community’s save limit.";

export class ArtifactFrameTooLarge extends Error {
  constructor() {
    super(ARTIFACT_SAVE_LIMIT_ERROR);
  }
}

export function artifactFrameLimit(info: unknown) {
  const relay = info as { limitation?: { max_message_length?: unknown } };
  const advertised = relay?.limitation?.max_message_length;
  return typeof advertised === "number" &&
    Number.isSafeInteger(advertised) &&
    advertised > 0
    ? Math.min(advertised, ARTIFACT_MAX_FRAME_BYTES)
    : ARTIFACT_MAX_FRAME_BYTES;
}

export const artifactFrameFits = (
  event: unknown,
  limit = ARTIFACT_MAX_FRAME_BYTES,
) => byteSize(["EVENT", event]) <= limit;

/** The preview annotation is optional. Choose the signed event before delivery. */
export async function signArtifactWithinFrame(
  template: EventTemplate,
  limit: number,
  sign: (template: EventTemplate) => Promise<RelayEvent>,
): Promise<RelayEvent> {
  const signedWithinLimit = async (candidate: EventTemplate) => {
    const signed = await sign(candidate);
    if (!artifactFrameFits(signed, limit)) throw new ArtifactFrameTooLarge();
    return signed;
  };
  try {
    return await signedWithinLimit(template);
  } catch (error) {
    if (!(error instanceof ArtifactFrameTooLarge)) throw error;
    const tags = template.tags.filter(([key]) => key !== "preview");
    if (tags.length === template.tags.length) throw error;
    return signedWithinLimit({ ...template, tags });
  }
}
