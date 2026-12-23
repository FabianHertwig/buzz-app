import { createContext, useContext } from "react";
import type { SeenStore } from "../../shared/design-system/ui/EducationHint";
import type { Tours } from "../../features/tours/service";

/** The host's Seen service, when it has one, for the sidebar's one-time tips. */
export const SeenContext = createContext<SeenStore | undefined>(undefined);

export const useSeen = () => useContext(SeenContext);

/** The host's tours service, which decides when the sidebar tour may open. */
export const ToursContext = createContext<Tours | undefined>(undefined);

export const useTours = () => useContext(ToursContext);

export {
  fromEarlierSidebarKey,
  gripTipKey,
  sidebarTourKey,
} from "./seen-keys";
