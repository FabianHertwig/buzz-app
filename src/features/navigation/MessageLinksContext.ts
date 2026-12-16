import { createContext } from "react";
import type { MessageLinkRouting } from "./message-link-community";

/** The app's routing for message links that name no community, for every
 * surface that opens links, plugin-embedded conversations included. */
export const MessageLinksContext = createContext<
  | Pick<
      MessageLinkRouting,
      "route" | "reaches" | "subscribeReach" | "elsewhere"
    >
  | undefined
>(undefined);
