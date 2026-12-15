import type { RelaySession } from "../relay/session";

export const MARKDOWN_IMAGE_LIMIT = 50;

export type MarkdownImageOptions = {
  session?: Pick<RelaySession, "media"> | undefined;
  /** Show a placeholder when media would load directly from its authored URL. */
  hideDirect?: boolean | undefined;
};
