import {
  cloneElement,
  useId,
  useState,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
} from "react";
import { PreviewCard } from "./PreviewCard";

/** What EducationHint needs from the host's Seen service. */
export type SeenStore = {
  has(key: string): boolean | undefined;
  mark(key: string): void;
  subscribe(listener: () => void): () => void;
};

const never = () => () => {};

/** True only once Seen has answered that this moment has not happened. */
export function useUnseen(seen: SeenStore | undefined, key: string) {
  return (
    useSyncExternalStore(seen?.subscribe ?? never, () => seen?.has(key)) ===
    false
  );
}

/**
 * A one-time tip about a feature, opened by hovering or focusing the control it
 * explains. It stays until the person uses the feature: the host marks
 * `seenKey` in Seen when they do, so hovering alone never retires it. Without
 * Seen, or once seen, the tip never opens.
 */
export function EducationHint({
  seen,
  seenKey,
  children,
  content,
  side = "bottom",
}: {
  seen: SeenStore | undefined;
  /** `<plugin-id>/<name>`; a new key shows an updated tip again. */
  seenKey: string;
  /** The one control the tip explains. */
  children: ReactElement<{ "aria-describedby"?: string | undefined }>;
  content: ReactNode;
  side?: "top" | "right" | "bottom" | "left";
}) {
  const unseen = useUnseen(seen, seenKey);
  const [open, setOpen] = useState(false);
  const id = useId();
  // The control keeps its own name; while the tip shows, it also describes
  // the control, so a keyboard user who reaches it hears the tip too.
  const describedBy =
    [children.props["aria-describedby"], unseen && open ? id : undefined]
      .filter(Boolean)
      .join(" ") || undefined;
  // The control keeps the same wrapper once the tip retires, so the use that
  // retires it (a keyboard press, say) keeps focus on the control.
  return (
    <PreviewCard
      trigger={cloneElement(children, { "aria-describedby": describedBy })}
      open={unseen && open}
      onOpenChange={setOpen}
      side={side}
      align="center"
      tone="inverse"
      id={id}
    >
      {content}
    </PreviewCard>
  );
}
