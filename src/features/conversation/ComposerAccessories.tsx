import {
  memo,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useSyncExternalStore,
} from "react";
import type { Contribution } from "../../plugins/contributions";
import type {
  ComposerAccessory,
  ComposerAccessoryProps,
  ComposerChip,
  ComposerChips,
  ContributionReader,
} from "./contracts";
import { ContributionBoundary, contributionKey } from "./ContributionBoundary";

/** The composer's commands for plugin chips, keyed by the owning
 * contribution; `ComposerAccessories` hands each owner only its own. */
export type DraftChips = Readonly<{
  /** Which message the chips belong to: the draft, or a scheduled message
   * being edited. A new one retires every command given for the last. */
  document: object;
  /** The message commands may reach right now; it moves on before the next
   * render, so a command for the last message misses at once. */
  current(): object;
  list: readonly (ComposerChip & { owner: string })[];
  insert(owner: string, chip: ComposerChip): boolean;
  remove(owner: string, id: string): boolean;
  update(owner: string, chip: ComposerChip): boolean;
}>;

export function ComposerAccessories({
  registry,
  placement,
  draftChips,
  ...props
}: ComposerAccessoryProps & {
  registry: ContributionReader<ComposerAccessory>;
  placement?: ComposerAccessory["placement"];
  draftChips?: DraftChips | undefined;
}) {
  const entries = useSyncExternalStore(
    registry.subscribe,
    registry.snapshot,
    registry.snapshot,
  );
  if (entries.length === 0) return props.renderMessageSummary?.() ?? null;
  const order = (entry: ComposerAccessory) =>
    Number.isFinite(entry.order) ? (entry.order ?? 0) : 0;
  const ordered = entries
    .filter(
      (entry) =>
        (entry.placement ?? "composer") ===
        (placement ?? (props.message ? "message" : "composer")),
    )
    .sort(
      (a, b) =>
        order(a) - order(b) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
    );
  const decorator = props.renderMessageSummary
    ? ordered.find((entry) => entry.decoratesMessageSummary)
    : undefined;
  return (
    <>
      {!decorator && props.renderMessageSummary?.()}
      {ordered.map((entry) => (
        <ContributionBoundary
          key={`${contributionKey(entry)}:${props.scope}:${props.channelId}:${props.message?.id ?? props.threadRootId ?? ""}`}
          fallback={
            <>
              {entry === decorator && props.renderMessageSummary?.()}
              <p role="status">{entry.title} unavailable</p>
            </>
          }
        >
          <OwnedAccessory
            entry={entry}
            registry={registry}
            {...props}
            draftChips={entry.chip ? draftChips : undefined}
            renderMessageSummary={
              entry === decorator ? props.renderMessageSummary : undefined
            }
          />
        </ContributionBoundary>
      ))}
    </>
  );
}
const OwnedAccessory = memo(function OwnedAccessory({
  entry,
  registry,
  draftChips,
  ...props
}: ComposerAccessoryProps & {
  entry: Contribution<ComposerAccessory>;
  registry: ContributionReader<ComposerAccessory>;
  draftChips?: DraftChips | undefined;
}) {
  const current = useRef(props);
  useLayoutEffect(() => {
    current.current = props;
  });
  const canOpenThread = !!props.openThread;
  // Made during render, so the accessory draws on its first render instead of
  // after a second commit. A set works only between its commit and cleanup;
  // a reveal after cleanup renders a fresh set, so retired ones stay retired.
  const session = props.session;
  const [generation, renew] = useReducer((count: number) => count + 1, 0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new generation replaces a retired set.
  const { commands, lifetime, active } = useMemo(() => {
    const lifetime = { live: false, retired: false };
    const active = () =>
      lifetime.live &&
      registry.snapshot().includes(entry) &&
      current.current.session === session;
    const commands: Pick<
      ComposerAccessoryProps,
      "open" | "openThread" | "onFocusedRemoval"
    > = {
      open: (target) => active() && current.current.open(target),
      onFocusedRemoval: () => {
        if (active()) current.current.onFocusedRemoval?.();
      },
      openThread: canOpenThread
        ? () => active() && (current.current.openThread?.() ?? false)
        : undefined,
    };
    return { commands, lifetime, active };
  }, [entry, registry, session, canOpenThread, generation]);
  useLayoutEffect(() => {
    if (lifetime.retired) return renew();
    lifetime.live = true;
    return () => {
      lifetime.live = false;
      lifetime.retired = true;
    };
  }, [lifetime]);
  // Availability is read during render, so it follows this render's host;
  // dispatch goes through the committed one. Both end when this mount retires.
  const retired = useRef(false);
  useLayoutEffect(() => {
    retired.current = false;
    return () => {
      retired.current = true;
    };
  }, []);
  const hostCanOpen = props.canOpen;
  const canOpen = useMemo(
    () => (target: string) =>
      !retired.current &&
      registry.snapshot().includes(entry) &&
      hostCanOpen(target),
    [registry, entry, hostCanOpen],
  );
  const owned = useOwnedChips(draftChips, entry.key, active);
  const Accessory = entry.component;
  return (
    <Accessory
      {...props}
      {...commands}
      canOpen={canOpen}
      {...(owned ? { chips: owned } : {})}
    />
  );
});

/** One owner's chips: the list keeps its identity while they don't change,
 * and the commands work only while the accessory's mount is live, as its
 * other commands do. */
function useOwnedChips(
  draft: DraftChips | undefined,
  owner: string,
  active: () => boolean,
): ComposerChips | undefined {
  const latest = useRef(draft);
  useLayoutEffect(() => {
    latest.current = draft;
  });
  const mine = (draft?.list ?? []).filter((chip) => chip.owner === owner);
  const signature = JSON.stringify(
    mine.map(({ id, label, items }) => [id, label, items ?? null]),
  );
  // Parsed back from the signature, so the list changes only when it does.
  const list = useMemo(
    () =>
      Object.freeze(
        (
          JSON.parse(signature) as [
            string,
            string,
            ComposerChip["items"] | null,
          ][]
        ).map(([id, label, items]) =>
          Object.freeze({
            id,
            label,
            ...(items !== null
              ? {
                  items: Object.freeze(
                    (items ?? []).map((item) => Object.freeze(item)),
                  ),
                }
              : {}),
          }),
        ),
      ),
    [signature],
  );
  const document = draft?.document;
  return useMemo(() => {
    if (!document) return undefined;
    // A command reaches only the message it was given for.
    const current = () =>
      active() && latest.current?.current() === document
        ? latest.current
        : undefined;
    return Object.freeze({
      list,
      insert: (chip: ComposerChip) => current()?.insert(owner, chip) ?? false,
      remove: (id: string) => current()?.remove(owner, id) ?? false,
      update: (chip: ComposerChip) => current()?.update(owner, chip) ?? false,
    });
  }, [document, list, owner, active]);
}
