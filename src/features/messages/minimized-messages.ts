import {
  useLayoutEffect,
  type RefObject,
  useRef,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import type { Contribution } from "../../plugins/contributions";
import type {
  ConversationExtensions,
  GutterMark,
  MessageRenderer,
  MinimizedMessageContext,
} from "../conversation/contracts";
import { findMessageRenderer } from "../conversation/MessageBody";
import type { ChannelMessage } from "../relay/contracts";
import { withoutRelayNotice } from "../relay/relayed-from";
import { isAttachmentOnly } from "./message-grouping";
import type { GutterRun } from "./message-grouping";
import { gutterRunRowSide, isVerifiedRelay } from "./activity-groups";
import { shortText } from "../markdown/plain-text";
import {
  canMinimizeMessage,
  isThreadTitleLine,
  threadTitleText,
} from "./thread-title-line";

/** Inline disclosures use either a renderer's presentation or a plain title. */
export type MinimizedMessage = Readonly<
  | { renderer: Contribution<MessageRenderer>; title: string }
  | { renderer?: never; title?: never }
>;
const plainTitle: MinimizedMessage = {};
export type MinimizedMessages = ReadonlyMap<string, MinimizedMessage>;

export function openMinimized(
  message: ChannelMessage,
  renderer: MessageRenderer | undefined,
  mark: GutterMark | undefined,
) {
  try {
    const target = renderer ? renderer.minimized : mark;
    return target?.open?.(message) === true;
  } catch {
    return false;
  }
}

function eligible(
  renderer: MessageRenderer,
  row: ChannelMessage,
  context: MinimizedMessageContext,
) {
  try {
    const presentation = renderer.minimized;
    if (!presentation) return false;
    if (!presentation.eligible) return !!row.threadTitle;
    return presentation.eligible(row, context) === true;
  } catch {
    return false;
  }
}

function minimizedTitle(renderer: MessageRenderer, row: ChannelMessage) {
  try {
    const title = renderer.minimized?.title?.(row)?.trim();
    if (title) return shortText(title.replace(/\s+/g, " "), 280);
  } catch {
    // A broken title still leaves the message accessible.
  }
  const content = row.relayedFrom?.verified
    ? withoutRelayNotice(row.content, row.relayedFrom.notice)
    : row.content;
  return threadTitleText(content, row.attachments);
}

const none: readonly never[] = [];
const empty = () => none;
const noSubscribe = () => () => {};

/** Subscribe once per list. Grouping, previews and memoized rows consume the
 * same presentation, including when a contribution changes without an edit. */
export function useMinimization(
  rows: readonly ChannelMessage[],
  extensions: ConversationExtensions | undefined,
  viewer: string | undefined,
  layout: MinimizedMessageContext["layout"],
  threadRoot?: ChannelMessage,
  startsThreads = true,
) {
  const messages = extensions?.messages;
  const messageRenderers = useSyncExternalStore(
    messages?.subscribe ?? noSubscribe,
    messages?.snapshot ?? empty,
    empty,
  );
  const reader = extensions?.minimizationPolicies;
  const entries = useSyncExternalStore(
    reader?.subscribe ?? noSubscribe,
    reader?.snapshot ?? empty,
    empty,
  );
  const policies = useMemo(
    () =>
      [...entries].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
    [entries],
  );
  const [revision, setRevision] = useState(0);
  useLayoutEffect(() => {
    const refresh = () => setRevision((n) => n + 1);
    const cleanup: (() => void)[] = [];
    for (const source of [
      ...policies,
      ...messageRenderers.map((entry) => entry.minimized),
    ]) {
      try {
        if (source?.subscribe) cleanup.push(source.subscribe(refresh));
      } catch (error) {
        console.warn("Minimization subscription failed", error);
      }
    }
    // Catch changes between rendering and installing the listeners.
    if (cleanup.length) refresh();
    return () => {
      for (const off of cleanup) {
        try {
          off();
        } catch (error) {
          console.warn("Minimization unsubscribe failed", error);
        }
      }
    };
  }, [messageRenderers, policies]);

  return useMemo(() => {
    void revision;
    const minimized = new Map<string, MinimizedMessage>();
    const kept = new Set<string>();
    const context = { layout, threadRoot };
    const hasPresentation = messageRenderers.some((entry) => entry.minimized);
    if (!startsThreads || policies.length || hasPresentation) {
      for (const message of rows) {
        if (!hasPresentation && !message.threadTitle) continue;
        if (!canMinimizeMessage(message)) continue;
        // These rows never mount the renderer's body.
        if (
          message.notice === "execution-failure" &&
          !message.edited &&
          !message.attachments.length
        )
          continue;
        const renderer = findMessageRenderer(messageRenderers, message);
        if (renderer) {
          if (
            isAttachmentOnly(message) ||
            !eligible(renderer, message, context)
          )
            continue;
        } else if (
          layout !== "timeline" ||
          isVerifiedRelay(message) ||
          !isThreadTitleLine(message)
        ) {
          continue;
        }
        if (
          policies.some((policy) => {
            try {
              return (
                policy.keepExpanded({ ...context, message, viewer }) === true
              );
            } catch (error) {
              console.warn("Minimization policy failed", error);
              return false;
            }
          })
        )
          kept.add(message.id);
        else if (renderer)
          minimized.set(message.id, {
            renderer,
            title: minimizedTitle(renderer, message),
          });
        else if (!startsThreads && message.replyCount === 0)
          minimized.set(message.id, plainTitle);
      }
    }
    // An inline title or exempt card cannot also fold into an activity or relay run.
    const separate = new Set([...minimized.keys(), ...kept]);
    return { messageRenderers, minimized, kept, separate };
  }, [
    revision,
    rows,
    policies,
    messageRenderers,
    viewer,
    layout,
    threadRoot,
    startsThreads,
  ]);
}

export function useMinimizationFocus({
  scroller,
  kept,
  focusedMessageId,
  runs,
  expandedActivity,
  compact,
  viewer,
}: {
  scroller: RefObject<HTMLElement | null>;
  kept: ReadonlySet<string>;
  focusedMessageId: string | undefined;
  runs: readonly GutterRun[];
  expandedActivity: ReadonlySet<string>;
  compact: boolean;
  viewer: string | undefined;
}) {
  // Responding can replace the focused control with a compact line or its
  // gutter mark. Restore focus only if the response didn't move it elsewhere.
  const previousKept = useRef(kept);
  useLayoutEffect(() => {
    const prior = previousKept.current;
    previousKept.current = kept;
    const id = focusedMessageId;
    const element = scroller.current;
    if (
      !id ||
      !prior.has(id) ||
      kept.has(id) ||
      !element ||
      element.ownerDocument.activeElement !== element.ownerDocument.body
    )
      return;
    const run = runs.find((run) => run.ids.includes(id));
    const row = run?.gutter.find((row) => row.id === id);
    let selector = `[data-thread-title] [data-message-id="${CSS.escape(id)}"] [data-message-action-anchor] > button`;
    const runId = run?.ids[0];
    if (
      run &&
      row &&
      runId &&
      !run.gutter.some((item) => expandedActivity.has(item.id))
    ) {
      const side = gutterRunRowSide(run.gutter, row, {
        compact,
        viewer,
      });
      selector = `[data-gutter-run="${CSS.escape(runId)}"] [data-gutter-side="${side}"]`;
    }
    element
      .querySelector<HTMLButtonElement>(selector)
      ?.focus({ preventScroll: true });
  }, [
    scroller,
    kept,
    focusedMessageId,
    runs,
    expandedActivity,
    compact,
    viewer,
  ]);
}
