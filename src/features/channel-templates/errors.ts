/** Why a channel wasn't created from a named section or template. Thrown
 * before anything is written, so a caller can retry without that choice. */
export type ChannelCreationErrorCode =
  | "section_not_found"
  | "section_ambiguous"
  | "template_not_found"
  | "template_ambiguous";

export class ChannelCreationError extends Error {
  constructor(
    readonly code: ChannelCreationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ChannelCreationError";
  }
}
