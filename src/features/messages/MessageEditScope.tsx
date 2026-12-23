import {
  createContext,
  useContext,
  useRef,
  type ReactNode,
  type RefObject,
} from "react";
import type { ChannelMessage } from "../relay/contracts";

type EditHandler = (row: ChannelMessage) => void;
type EditScopeValue = {
  current: EditHandler | undefined;
  input: RefObject<HTMLElement | null>;
  /** The scope's message list, where Up from an empty composer selects. */
  list: RefObject<HTMLElement | null>;
  focusTarget(): HTMLElement | null;
  exactRows?: (() => readonly ChannelMessage[]) | undefined;
};
const EditScope = createContext<EditScopeValue | undefined>(undefined);
const ShownThread = createContext<string | undefined>(undefined);

/** A timeline and its composer share a target; nested threads/viewers own their scope.
 * `threadRootId` names the thread it shows, once known. */
export function MessageEditScope({
  threadRootId,
  children,
}: {
  threadRootId?: string | undefined;
  children: ReactNode;
}) {
  const parent = useContext(EditScope);
  const scope = useRef<EditScopeValue>({
    current: undefined,
    input: { current: null },
    list: { current: null },
    focusTarget(): HTMLElement | null {
      const input = scope.current.input.current;
      return input?.isConnected ? input : (parent?.focusTarget() ?? null);
    },
  });
  return (
    <EditScope.Provider value={scope.current}>
      <ShownThread.Provider value={threadRootId}>
        {children}
      </ShownThread.Provider>
    </EditScope.Provider>
  );
}
export const useMessageEditScope = () => useContext(EditScope);
/** The thread these rows are shown in; undefined in a channel's timeline. */
export const useShownThread = () => useContext(ShownThread);
