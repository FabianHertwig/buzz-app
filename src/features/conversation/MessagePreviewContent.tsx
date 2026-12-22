import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type {
  ContributionReader,
  MessagePreviewSource,
  MessageRenderer,
} from "./contracts";

type PreviewContent = (message: MessagePreviewSource) => string;

/** The message's preview source text: the first renderer's non-blank answer in
 * contribution order, otherwise the message's own content. */
export function messagePreviewContent(
  renderers: readonly MessageRenderer[],
  message: MessagePreviewSource,
): string {
  for (const renderer of renderers) {
    try {
      const text = renderer.preview?.text(message);
      if (typeof text === "string" && text.trim()) return text;
    } catch {
      // A broken optional preview leaves the message's own text.
    }
  }
  return message.content;
}

function subscribePreviews(
  renderers: readonly MessageRenderer[],
  listener: () => void,
) {
  const stops = renderers.map((renderer) => {
    try {
      return renderer.preview?.subscribe?.(listener);
    } catch {
      return undefined;
    }
  });
  return () => {
    for (const stop of stops) {
      try {
        stop?.();
      } catch {
        // One plugin's failed cleanup must not keep the others subscribed.
      }
    }
  };
}

const ownContent: PreviewContent = (message) => message.content;
const MessagePreviewContext = createContext<PreviewContent>(ownContent);

export const useMessagePreviewContent = () => useContext(MessagePreviewContext);

/** Gives list previews the active renderers' text, and draws them again when a
 * renderer comes, goes or reports a change. */
export function MessagePreviewProvider({
  messages,
  children,
}: {
  messages: ContributionReader<MessageRenderer>;
  children: ReactNode;
}) {
  const renderers = useSyncExternalStore(
    messages.subscribe,
    messages.snapshot,
    messages.snapshot,
  );
  const [revision, changed] = useReducer((count: number) => count + 1, 0);
  useEffect(() => subscribePreviews(renderers, changed), [renderers]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: A new function per revision is what redraws memoized rows.
  const content = useMemo<PreviewContent>(
    () => (message) => messagePreviewContent(renderers, message),
    [renderers, revision],
  );
  return (
    <MessagePreviewContext value={content}>{children}</MessagePreviewContext>
  );
}
