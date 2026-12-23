import { useSyncExternalStore } from "react";
import { type Contribution, resolveMatch } from "../../plugins/contributions";
import type { ChannelMessage } from "../relay/contracts";
import type {
  ContributionReader,
  GutterMark,
  MessageRenderer,
} from "./contracts";
import { ContributionBoundary, contributionKey } from "./ContributionBoundary";
import { ThreadIcon } from "../../shared/design-system/icons";

const empty: readonly Contribution<GutterMark>[] = [];
const noSubscribe = () => () => {};
const noMarks = () => empty;

export function useGutterMarks(
  registry: ContributionReader<GutterMark> | undefined,
) {
  return useSyncExternalStore(
    registry?.subscribe ?? noSubscribe,
    registry?.snapshot ?? noMarks,
    noMarks,
  );
}

/** Optional matchers cannot hide a message or prevent another match. */
export function matchingGutterMark(
  entries: readonly Contribution<GutterMark>[],
  message: ChannelMessage,
) {
  return resolveMatch(entries, message);
}

export function gutterPreviewLabel({
  inline,
  relayed,
  mark,
  name,
  title,
  chatLabel,
}: {
  inline: boolean;
  relayed: boolean;
  mark: GutterMark | undefined;
  name: string;
  title: string;
  chatLabel?: string | undefined;
}) {
  if (inline || relayed) {
    const author = chatLabel ? `${name} from ${chatLabel}` : name;
    return `${mark?.open ? mark.title : "Show message"}: ${author}: ${title}`;
  }
  return `${mark?.open ? mark.title : "Open thread"}: ${title} by ${name}`;
}

export function GutterMarkBadge({
  mark,
  message,
  renderer,
}: {
  mark: Contribution<GutterMark> | undefined;
  message: ChannelMessage;
  renderer?: MessageRenderer | undefined;
}) {
  const fallback = mark ? (
    <ContributionBoundary
      key={contributionKey(mark)}
      resetIdentity={message}
      fallback={<ThreadIcon />}
    >
      <mark.badge message={message} />
    </ContributionBoundary>
  ) : (
    <ThreadIcon />
  );
  const Badge = renderer?.minimized?.badge;
  if (!renderer || !Badge) return fallback;
  return (
    <ContributionBoundary
      key={contributionKey(renderer)}
      resetIdentity={message}
      fallback={fallback}
    >
      <Badge message={message} />
    </ContributionBoundary>
  );
}
