import {
  type ReactNode,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { Contribution } from "../../plugins/contributions";
import type {
  ContributionReader,
  ConversationKind,
  DetailsPolicy,
} from "../conversation/contracts";
import type { ChannelMessage } from "../relay/contracts";
import { Button } from "../../shared/design-system/ui/Button";
import { useDetailsDisplayPreference } from "./details-preference";
import styles from "./Messages.module.css";

const HEADING = /^H[1-6]$/;
const NO_POLICIES: readonly Contribution<DetailsPolicy>[] = [];
const noPolicies = () => NO_POLICIES;
const unsubscribed = () => () => {};
const warned = new Set<string>();
const warnOnce = (key: string, text: string, error: unknown) => {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(text, error);
};

// Frozen before its values, so a cycle ends at an object already frozen.
const freeze = <T extends object>(item: T): T => {
  if (Object.isFrozen(item)) return item;
  Object.freeze(item);
  for (const nested of Object.values(item))
    if (nested && typeof nested === "object") freeze(nested);
  return item;
};

/** A frozen copy for policies, or undefined when the row can't be copied, so
 * the row shows as it would without them. */
function sharedCopy(message: ChannelMessage) {
  try {
    return freeze(structuredClone(message));
  } catch (error) {
    warnOnce(
      `copy:${message.id}`,
      "Details policies skipped a message that can't be copied",
      error,
    );
    return undefined;
  }
}

/** The lines of the brief, from the style sheet. */
const briefLines = (clip: HTMLElement) =>
  Number.parseInt(
    getComputedStyle(clip).getPropertyValue("--details-lines"),
    10,
  ) || 4;

/** Whether the chat holds back any of the message: a later block, or a brief
 * longer than its lines. The brief follows a leading heading when an older
 * details message has one. Past a parse limit, the chat shows the body as one
 * block of text, and the brief is its first lines. */
function holdsBack(clip: HTMLElement) {
  const text = clip.firstElementChild;
  if (!text) return false;
  if (text.classList.contains(styles.plainText ?? "")) {
    const lines = briefLines(clip);
    // Expanded, nothing clips it, so compare its height with the brief's
    // lines, which also counts the lines that it wraps. Half a line more
    // allows for inline content that makes a line taller.
    const lineHeight = Number.parseFloat(getComputedStyle(text).lineHeight);
    return (
      text.scrollHeight > text.clientHeight + 1 ||
      text.scrollHeight > (lines + 0.5) * lineHeight ||
      (text.textContent ?? "").trimEnd().split("\n").length > lines
    );
  }
  const blocks = [...text.children];
  const shown = blocks[0] && HEADING.test(blocks[0].tagName) ? 2 : 1;
  return (
    blocks.length > shown ||
    blocks
      .slice(0, shown)
      .some((block) => block.scrollHeight > block.clientHeight + 1)
  );
}

/** What a details message shows, kept by a list that unmounts rows it scrolls
 * away from, so one comes back as the reader left it. */
export type DetailsState = {
  toggled?: boolean | undefined;
  wasLatest: boolean;
  policyOpened?: true | undefined;
};

/** A details message reads in the chat as its opening brief, and expands and
 * folds in place, in a channel as in a thread. The latest one from the
 * viewer's own agent starts expanded unless the setting says otherwise, and
 * stays so as newer messages arrive. A plugin's details policy can open any
 * one, which then stays open the same way. */
export function DetailsMessage({
  messageId,
  preview,
  onExpand,
  onAutoOpen,
  kept,
  latestOwn = false,
  message,
  policies,
  conversationKind,
  latest = false,
}: {
  messageId: string;
  /** The whole message as the chat renders it; only its brief shows until it
   * expands. */
  preview: ReactNode;
  /** Expanding or folding, which is reading intent. */
  onExpand?: (() => void) | undefined;
  /** Drawn expanded as the latest, before the list places it. */
  onAutoOpen?: ((messageId: string) => void) | undefined;
  /** Where a list that unmounts rows keeps what each one shows. */
  kept?: Map<string, DetailsState> | undefined;
  /** The conversation's latest message, from one of the viewer's agents. */
  latestOwn?: boolean | undefined;
  message?: ChannelMessage | undefined;
  policies?: ContributionReader<DetailsPolicy> | undefined;
  /** Unset outside a conversation, where no policy is asked. */
  conversationKind?: ConversationKind | undefined;
  /** The last public message in this view. */
  latest?: boolean | undefined;
}) {
  const opens = useDetailsDisplayPreference().display === "open";
  const saved = kept?.get(messageId);
  // Once the latest, it stays open: a newer message never folds the one
  // being read.
  const [wasLatest, setWasLatest] = useState(latestOwn || !!saved?.wasLatest);
  if (latestOwn && !wasLatest) setWasLatest(true);
  // Read here rather than by the row, which is memoized: enabling, disabling
  // or reloading a plugin re-renders only this.
  const active = useSyncExternalStore(
    policies?.subscribe ?? unsubscribed,
    policies?.snapshot ?? noPolicies,
    policies?.snapshot ?? noPolicies,
  );
  const [policyOpened, setPolicyOpened] = useState(!!saved?.policyOpened);
  // Policies are asked only in a conversation, and not once one has opened it.
  const asks =
    !policyOpened && conversationKind !== undefined && active.length > 0;
  const shared = useMemo(
    () => (asks && message ? sharedCopy(message) : undefined),
    [asks, message],
  );
  const policyOpens =
    !!shared &&
    conversationKind !== undefined &&
    active.some((policy) => {
      try {
        return (
          policy.opensByDefault(shared, {
            conversationKind,
            isLatest: latest,
          }) === true
        );
      } catch (error) {
        warnOnce(
          `${policy.key}:${policy.revision}`,
          `Details policy ${policy.key} failed`,
          error,
        );
        return false;
      }
    });
  if (policyOpens) setPolicyOpened(true);
  // Until it is folded or expanded, it follows the setting.
  const [toggled, setToggled] = useState(saved?.toggled);
  const expanded = toggled ?? ((opens && wasLatest) || policyOpened);
  useLayoutEffect(() => {
    if (wasLatest || policyOpened || toggled !== undefined)
      kept?.set(messageId, {
        toggled,
        wasLatest,
        ...(policyOpened && { policyOpened }),
      });
  }, [kept, messageId, toggled, wasLatest, policyOpened]);
  const autoOpen = expanded && toggled === undefined;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the list places it once each time it opens on its own.
  useLayoutEffect(() => {
    if (autoOpen) onAutoOpen?.(messageId);
  }, [autoOpen, messageId]);
  const toggle = (next: boolean) => {
    onExpand?.();
    setToggled(next);
  };
  const clip = useRef<HTMLDivElement>(null);
  const [clipped, setClipped] = useState(false);
  // Expanded, nothing is held back; the toggle stays for Show less. One that
  // starts expanded offers it when there is more than its brief, also once a
  // narrower pane wraps it past the brief.
  useLayoutEffect(() => {
    const element = clip.current;
    if (!element) return;
    const measure = expanded
      ? () => setClipped((was) => was || holdsBack(element))
      : () => setClipped(holdsBack(element));
    measure();
    const resized =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(measure);
    resized?.observe(element);
    // An edit can add text that the brief's lines clip at the same height.
    const changed =
      typeof MutationObserver === "undefined"
        ? undefined
        : new MutationObserver(measure);
    changed?.observe(element, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    return () => {
      resized?.disconnect();
      changed?.disconnect();
    };
  }, [expanded]);
  return (
    <div className={styles.detailsPreview} data-clipped={clipped || undefined}>
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: Show more is the keyboard path; this only widens the pointer target. */}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: Show more is the keyboard path; this only widens the pointer target. */}
      <div
        ref={clip}
        className={expanded ? styles.detailsBody : styles.detailsClip}
        onClick={(event) => {
          // Links, mentions and selected text keep their own meaning.
          if (
            !clipped ||
            expanded ||
            (event.target instanceof Element &&
              event.target.closest("a, button, [role=button]")) ||
            !getSelection()?.isCollapsed
          )
            return;
          toggle(true);
        }}
      >
        {preview}
      </div>
      {clipped && (
        <span className={styles.detailsMore}>
          <Button
            variant="link"
            size="inline"
            aria-expanded={expanded}
            onClick={() => toggle(!expanded)}
          >
            {expanded ? "Show less" : "Show more"}
          </Button>
        </span>
      )}
    </div>
  );
}
