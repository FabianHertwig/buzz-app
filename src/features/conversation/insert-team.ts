import { createContext } from "react";
import type { MentionRecipient } from "../messages/mention-draft";

/** Tags a saved team as one chip that notifies each of `recipients`,
 * all-or-nothing, as `insertMentions` inserts them one by one. */
export type InsertTeam = (
  recipients: readonly MentionRecipient[],
  team: string,
) => boolean;

/** Host-internal, outside the plugin contract: given only to a bundled tool,
 * and revoked with its other commands. */
export const InsertTeamContext = createContext<InsertTeam | undefined>(
  undefined,
);
