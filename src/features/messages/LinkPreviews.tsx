import {
  type ComponentProps,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { resolveMatch, type Contribution } from "../../plugins/contributions";
import {
  ContributionBoundary,
  contributionKey,
} from "../conversation/ContributionBoundary";
import { LinkDismissContext } from "../conversation/LinkLabelContext";
import type {
  ContributionReader,
  LinkPreviewProps,
  LinkPreviewRenderer,
  LinkPreviewSettings,
  LinkPreviewStatus,
} from "../conversation/contracts";
import { useTargetOpener } from "../conversation/opener";
import { combineStatuses, linkPreviewStatus } from "./link-preview-status";
import type { PreviewLink } from "./preview-links";
import { RailView } from "./card-expansion";
import { type AskedSizes, cardChoice, cardSize } from "./card-sizes";
import { PreviewRail, type RailCard, type RailItem } from "./PreviewRail";
import styles from "./LinkPreviews.module.css";

/** A message previews this many of its links; the rest stay plain links. */
const MAX_PREVIEWS = 5;

const none: readonly Contribution<LinkPreviewRenderer>[] = [];
const noSubscribe = () => () => {};
const noSnapshot = () => none;
const noStatuses = combineStatuses([]);
const noRegistry: ContributionReader<LinkPreviewRenderer> = {
  snapshot: noSnapshot,
  subscribe: noSubscribe,
};

/** One card, with the host's opener for targets other than its link. */
function LinkPreviewCard({
  url,
  messageId,
  registry,
  renderer,
  card: { size, report, expand, collapse },
  open,
  dismiss,
}: {
  url: string;
  messageId: string | undefined;
  registry: ContributionReader<LinkPreviewRenderer>;
  renderer: Contribution<LinkPreviewRenderer>;
  card: RailCard;
  open(): boolean;
  dismiss: (() => Promise<void>) | undefined;
}) {
  const opener = useTargetOpener<LinkPreviewRenderer>(registry, renderer);
  const props = {
    url,
    open,
    opener,
    dismiss,
    report,
    ...(size ? { size } : {}),
    ...(expand ? { expand } : {}),
    ...(collapse ? { collapse } : {}),
  } satisfies Omit<LinkPreviewProps, "messageId">;
  if (renderer.drafts) {
    const Preview = renderer.component;
    return <Preview {...props} messageId={messageId} />;
  }
  if (messageId === undefined) return null;
  const Preview = renderer.component;
  return <Preview {...props} messageId={messageId} />;
}

function hostOf(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** Drawn by the host while a renderer reports `needs-setup`. It passes no
 * message content to the plugin and runs nothing; setup happens in Settings. */
function LinkPreviewSetup({
  url,
  title,
  onOpenSettings,
}: {
  url: string;
  title: string;
  onOpenSettings(): void;
}) {
  return (
    <button
      type="button"
      className={styles.setup}
      onClick={onOpenSettings}
      data-link-preview-setup
    >
      <span className={styles.setupTitle}>Set up {title} for previews</span>{" "}
      <span className={styles.setupDetail}>{hostOf(url)} · Open Settings</span>
    </button>
  );
}

type LinkSource = Readonly<{
  links: readonly PreviewLink[];
  /** Absent for a draft's links, which draw only renderers that set `drafts`. */
  messageId?: string | undefined;
  registry: ContributionReader<LinkPreviewRenderer> | undefined;
  onOpenLink(url: string): boolean;
  /** Plugin Settings cards; without them, renderers that need setup draw no card. */
  settings?: LinkPreviewSettings | undefined;
}>;

/** Each renderer's status, and the Settings card a renderer that needs setup
 * opens, read for the renderers that claimed a link. */
function useRendererStates(
  distinct: readonly Contribution<LinkPreviewRenderer>[],
  registry: LinkSource["registry"],
  settings: LinkSource["settings"],
) {
  const identity = distinct.map(contributionKey).join(",");
  // biome-ignore lint/correctness/useExhaustiveDependencies: identity names exactly the registrations in distinct.
  const statuses = useMemo(
    () =>
      registry
        ? combineStatuses(
            distinct.map((renderer) => linkPreviewStatus(registry, renderer)),
          )
        : noStatuses,
    [registry, identity],
  );
  const snapshot = useSyncExternalStore(
    statuses.subscribe,
    statuses.get,
    statuses.get,
  );
  const read = snapshot.split(",");
  const statusOf = new Map(
    distinct.map((renderer, index) => [
      renderer,
      (read[index] ?? "checking") as LinkPreviewStatus,
    ]),
  );
  const sections = distinct.map((renderer) =>
    renderer.settings ? `${renderer.pluginId}/${renderer.settings}` : "",
  );
  const readSettings = () =>
    sections
      .map((section) => (section && settings?.has(section) ? "1" : "0"))
      .join("");
  const available = useSyncExternalStore(
    settings?.subscribe ?? noSubscribe,
    readSettings,
    readSettings,
  );
  const sectionOf = new Map(
    distinct.flatMap((renderer, index) => {
      const section = sections[index];
      return section && available[index] === "1" ? [[renderer, section]] : [];
    }),
  );
  return { statusOf, sectionOf };
}

/** The slot a ready card starts in and the other one it declared, from what
 * its renderer declares. */
function linkSlots(
  renderer: Contribution<LinkPreviewRenderer>,
  url: string,
  asked: AskedSizes,
): Pick<RailItem, "slot" | "alternate"> {
  const choice = cardChoice(renderer, url, url, asked);
  if (!choice) return { slot: undefined };
  const large =
    choice.large === undefined ? undefined : { large: choice.large };
  if (!large) return { slot: "small" };
  if (!choice.small) return { slot: large };
  return cardSize(choice) === "large"
    ? { slot: large, alternate: "small" }
    : { slot: "small", alternate: large };
}

type LinkRegistry = ContributionReader<LinkPreviewRenderer>;

function useLinkRenderers(registry: LinkRegistry | undefined) {
  return useSyncExternalStore(
    registry?.subscribe ?? noSubscribe,
    registry?.snapshot ?? noSnapshot,
    registry?.snapshot ?? noSnapshot,
  );
}

type Claim = PreviewLink &
  Readonly<{
    renderer: Contribution<LinkPreviewRenderer>;
  }>;

/** The links that get a card, each with the renderer that claims it. */
function claims(
  links: readonly PreviewLink[],
  renderers: ReturnType<LinkRegistry["snapshot"]>,
  messageId: string | undefined,
): Claim[] {
  return (
    links
      .flatMap(({ url, at }) => {
        const renderer = resolveMatch(renderers, url);
        return renderer ? [{ url, at, renderer }] : [];
      })
      // Links, not drawn cards, fill the places, so an empty card never pulls
      // in a later link and the row stays as it first drew.
      .slice(0, MAX_PREVIEWS)
      // The draft shows the card the sent message will, or none: a renderer
      // that skips drafts must not hand its link to a catch-all behind it.
      .filter(({ renderer }) => messageId !== undefined || renderer.drafts)
  );
}

/** The host's card for a link whose renderer needs setup first. */
function setupItem(
  { url, renderer }: Claim,
  reader: ContributionReader<LinkPreviewRenderer>,
  settings: LinkPreviewSettings,
  section: string,
): RailItem {
  return {
    key: `setup:${contributionKey(renderer)}:${url}`,
    kind: "link",
    slot: undefined,
    reports: true,
    render: () => (
      <LinkPreviewSetup
        url={url}
        title={renderer.title}
        onOpenSettings={() => {
          if (reader.snapshot().includes(renderer) && settings.has(section))
            settings.open(section);
        }}
      />
    ),
  };
}

/** The card a ready renderer draws for its link. */
function cardItem(
  { url, renderer }: Claim,
  card: Pick<
    ComponentProps<typeof LinkPreviewCard>,
    "messageId" | "open" | "dismiss"
  > & { reader: ContributionReader<LinkPreviewRenderer>; asked: AskedSizes },
): RailItem {
  const key = contributionKey(renderer);
  const { reader, asked, ...props } = card;
  return {
    key: `${key}:${url}`,
    kind: "link",
    ...linkSlots(renderer, url, asked),
    reports: true,
    render: (drawn) => (
      <ContributionBoundary fallback={null} resetIdentity={key}>
        <LinkPreviewCard
          {...props}
          url={url}
          registry={reader}
          renderer={renderer}
          card={drawn}
        />
      </ContributionBoundary>
    ),
  };
}

/** A message's or draft's links as preview rail cards: the first five links a
 * renderer claims, each drawn by its renderer, or by the host's setup card
 * while the renderer needs setup. */
export function useLinkPreviewItems({
  links,
  messageId,
  registry,
  onOpenLink,
  settings,
}: LinkSource): { items: RailItem[]; claimed: boolean } {
  const renderers = useLinkRenderers(registry);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const dismissLink = useContext(LinkDismissContext);
  const [asked] = useState<AskedSizes>(() => new WeakMap());
  const matched = claims(links, renderers, messageId);
  const distinct = [...new Set(matched.map(({ renderer }) => renderer))];
  const { statusOf, sectionOf } = useRendererStates(
    distinct,
    registry,
    settings,
  );
  const reader = registry ?? noRegistry;
  const items = matched.flatMap((claim): RailItem[] => {
    const { url, at, renderer } = claim;
    const status = statusOf.get(renderer) ?? "checking";
    const section = sectionOf.get(renderer);
    if (status === "checking") return [];
    if (status === "needs-setup")
      return section && settings
        ? [setupItem(claim, reader, settings, section)]
        : [];
    return [
      cardItem(claim, {
        messageId,
        reader,
        asked,
        open: () =>
          live.current && reader.snapshot().includes(renderer)
            ? onOpenLink(url)
            : false,
        dismiss:
          dismissLink && at !== undefined
            ? () => dismissLink({ url, at })
            : undefined,
      }),
    ];
  });
  return { items, claimed: matched.length > 0 };
}

/** A message's or draft's link cards in its preview rails, after `attachments`. */
export function LinkPreviews({
  links,
  messageId,
  registry,
  onOpenLink,
  settings,
  attachments = [],
  ...rail
}: LinkSource & {
  /** The message's file and audio cards. */
  attachments?: readonly RailItem[] | undefined;
} & Omit<ComponentProps<typeof PreviewRail>, "items" | "sent" | "expansion">) {
  const view = useContext(RailView);
  const { items, claimed } = useLinkPreviewItems({
    links,
    messageId,
    registry,
    onOpenLink,
    settings,
  });
  return (
    <PreviewRail
      {...rail}
      items={[...attachments, ...items]}
      keepEmpty={claimed}
      sent={messageId !== undefined}
      expansion={view && messageId ? `${view}\n${messageId}` : undefined}
    />
  );
}
