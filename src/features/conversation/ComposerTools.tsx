import {
  Fragment,
  memo,
  useCallback,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { Contribution } from "../../plugins/contributions";
import { isBundledContribution } from "../../plugins/provenance";
import type {
  ComposerTool,
  ComposerToolProps,
  ContributionReader,
  TargetOpener,
} from "./contracts";
import { ComposerMenuRow } from "./ComposerMenuRow";
import { useComposerMenu } from "./composer-menu";
import { ContributionBoundary, contributionKey } from "./ContributionBoundary";
import { InsertTeamContext, type InsertTeam } from "./insert-team";
import { useTargetOpener } from "./opener";

type HostToolProps = Omit<ComposerToolProps, keyof TargetOpener> & {
  /** Reaches bundled tools alone, through `InsertTeamContext`. */
  insertTeam?: InsertTeam;
};

const order = (tool: ComposerTool) =>
  Number.isFinite(tool.order) ? (tool.order ?? 0) : 0;

/** Tools ordered at or below this join the recipients' group at the row's
 * start, which never folds. */
export const leadingOrder = -100;
/** Where the host's attach button and formatting toggle sit among the tools,
 * as `ComposerTool.order` documents. */
export const attachOrder = -30;
export const formattingOrder = -20;

/** Toolbar order, shared by everything that lays tools and host controls
 * out: by `order`, then by key so ties never shuffle. */
export const byOrder = (
  a: Readonly<{ order: number; key: string }>,
  b: Readonly<{ order: number; key: string }>,
) => a.order - b.order || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

/** A host control placed among the tools by `order`, as a tool would be. */
export type HostToolSlot = Readonly<{
  key: string;
  order: number;
  node: ReactNode;
}>;

const none: readonly Contribution<ComposerTool>[] = [];
const noTools: ContributionReader<ComposerTool> = {
  snapshot: () => none,
  subscribe: () => () => {},
};

function useTools(
  registry: ContributionReader<ComposerTool>,
  placement: "send" | undefined,
) {
  const tools = useSyncExternalStore(
    registry.subscribe,
    registry.snapshot,
    registry.snapshot,
  );
  return useMemo(
    () => tools.filter((tool) => tool.placement === placement),
    [tools, placement],
  );
}

/** The tools of a placement in toolbar order, past the recipients' group:
 * each one's key, `order`, whether it can fold into the menu, and whether an
 * installed plugin draws it, so the host's own row stands in for it there. */
export function useComposerToolOrder(
  registry: ContributionReader<ComposerTool> | undefined,
  placement?: "send",
) {
  const tools = useTools(registry ?? noTools, placement);
  return useMemo(
    () =>
      tools
        .map((tool) => ({
          key: tool.key,
          order: order(tool),
          installed: !isBundledContribution(tool),
          folds: !isBundledContribution(tool) || !!tool.menuComponent,
        }))
        // Only the tool row has a recipients' group to leave out.
        .filter((tool) => placement === "send" || tool.order > leadingOrder)
        .sort(byOrder),
    [tools, placement],
  );
}

export const ComposerTools = memo(function ComposerTools({
  registry,
  renderLeading,
  placement,
  hidden,
  menu = false,
  compact = false,
  host,
  slot,
  installedRow,
  ...props
}: Omit<HostToolProps, "compact"> & {
  registry: ContributionReader<ComposerTool>;
  /** Host layout for the tools ordered at or below `leadingOrder`; preserves DOM order. */
  renderLeading?: (tools: ReactNode) => ReactNode;
  /** The tools this instance draws: the tool row's, or those placed beside Send. */
  placement?: "send" | undefined;
  /** Keys of the tools whose menu row stands in for them: on the toolbar
   * they leave, and in the menu only they draw. An installed plugin's tool
   * stays mounted on the toolbar, for `slot` to hide. */
  hidden?: ReadonlySet<string> | undefined;
  /** Draws the menu rows of the `hidden` tools, inside the host's menu. */
  menu?: boolean;
  /** Tools that stay on the toolbar draw their most compact form. */
  compact?: boolean;
  /** Host controls drawn among the tools by their `order`. */
  host?: readonly HostToolSlot[] | undefined;
  /** Wraps each tool, on the toolbar or as a menu row, by key, as the
   * host's fold reads it. */
  slot?: ((key: string, node: ReactNode) => ReactNode) | undefined;
  /** Draws the menu row of an installed plugin's tool. */
  installedRow?: ((key: string, title: string) => ReactNode) | undefined;
}) {
  const tools = useTools(registry, placement);
  // Activation/re-enable order must not shuffle the visual or keyboard order.
  const sorted = useMemo(
    () =>
      tools
        .filter((tool) =>
          menu
            ? !!hidden?.has(tool.key) &&
              (!isBundledContribution(tool) || !!tool.menuComponent)
            : !(
                isBundledContribution(tool) &&
                tool.menuComponent &&
                hidden?.has(tool.key)
              ),
        )
        .map((tool) => ({ tool, key: tool.key, order: order(tool) }))
        .sort(byOrder),
    [tools, hidden, menu],
  );
  // What only bundled tools get: the faces' overflow count and `compact`.
  const { audience } = props;
  const sharedAudience = useMemo(() => {
    if (!audience || audience.overflow === undefined) return audience;
    const { overflow: _overflow, ...rest } = audience;
    return rest;
  }, [audience]);
  const render = (tool: Contribution<ComposerTool>) => {
    const bundled = isBundledContribution(tool);
    const node =
      menu && !bundled ? (
        installedRow?.(tool.key, tool.title)
      ) : (
        <ContributionBoundary
          key={contributionKey(tool)}
          // A broken menu row is left out rather than drawn as a status.
          fallback={
            menu ? null : <span role="status">{tool.title} unavailable</span>
          }
        >
          <OwnedTool
            tool={tool}
            registry={registry}
            menu={menu}
            {...props}
            audience={bundled ? audience : sharedAudience}
            {...(bundled && compact && !menu && { compact: true as const })}
          />
        </ContributionBoundary>
      );
    return slot ? (
      <Fragment key={contributionKey(tool)}>{slot(tool.key, node)}</Fragment>
    ) : (
      node
    );
  };
  const leading = renderLeading && !menu;
  const rest = [
    ...sorted.filter((item) => !leading || item.order > leadingOrder),
    ...(host ?? []).map((item) => ({ ...item, tool: undefined })),
  ].sort(byOrder);
  const drawn = rest.map((item) =>
    item.tool ? (
      render(item.tool)
    ) : (
      <Fragment key={`host:${item.key}`}>{item.node}</Fragment>
    ),
  );
  if (!leading) return drawn;
  return (
    <>
      {renderLeading(
        sorted
          .filter((item) => item.order <= leadingOrder)
          .map((item) => render(item.tool)),
      )}
      {drawn}
    </>
  );
});
/** Just the fields the contract gives a tool's mention: a tool inserts a
 * mention that notifies, never one named without notifying. Anything else
 * passes through for the composer to reject. */
const notifying = <T,>(recipient: T): T => {
  if (!recipient || typeof recipient !== "object") return recipient;
  const { pubkey, name, agent } = recipient as Record<string, unknown>;
  return { pubkey, name, ...(agent ? { agent } : {}) } as T;
};
// Props are stable across keystrokes when the host passes stable commands.
const OwnedTool = memo(function OwnedTool({
  tool,
  registry,
  insertTeam,
  menu,
  ...props
}: HostToolProps & {
  tool: Contribution<ComposerTool>;
  registry: ContributionReader<ComposerTool>;
  menu: boolean;
}) {
  const current = useRef({ ...props, insertTeam });
  useLayoutEffect(() => {
    current.current = { ...props, insertTeam };
  });
  // Made during render, so the tool draws on its first render instead of
  // after a second commit. A set works only between its commit and cleanup;
  // a reveal after cleanup renders a fresh set, so retired ones stay retired.
  const [generation, renew] = useReducer((count: number) => count + 1, 0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new generation replaces a retired set.
  const { commands, teams, lifetime } = useMemo(() => {
    const lifetime: {
      live: boolean;
      retired: boolean;
      release: (() => void) | undefined;
      /** The fold holds this tool still has; they end with it. */
      holds: Set<() => void>;
    } = {
      live: false,
      retired: false,
      release: undefined,
      holds: new Set(),
    };
    const active = () =>
      lifetime.live &&
      registry.snapshot().includes(tool) &&
      !current.current.disabled;
    const commands: Pick<
      ComposerToolProps,
      | "insertText"
      | "insertMention"
      | "insertMentions"
      | "replaceRecipients"
      | "replaceRecipientsIfEmpty"
      | "insertResource"
      | "focus"
      | "capture"
    > = {
      capture: (Capture) => {
        if (!active() || !current.current.capture) return false;
        const cancel = current.current.capture((props) => (
          <Capture
            {...props}
            accept={(recording) => active() && props.accept(recording)}
          />
        ));
        if (!cancel) return false;
        lifetime.release = cancel;
        return () => {
          cancel();
          if (lifetime.release === cancel) lifetime.release = undefined;
        };
      },
      insertText: (text) =>
        active() ? current.current.insertText(text) : false,
      insertMention: (recipient) =>
        active() ? current.current.insertMention(notifying(recipient)) : false,
      insertMentions: (recipients) =>
        active()
          ? current.current.insertMentions(
              Array.isArray(recipients)
                ? recipients.map(notifying)
                : recipients,
            )
          : false,
      replaceRecipients: (recipients) =>
        active() ? current.current.replaceRecipients(recipients) : false,
      replaceRecipientsIfEmpty: (recipients) =>
        active()
          ? (current.current.replaceRecipientsIfEmpty?.(recipients) ?? false)
          : false,
      insertResource: (resource) =>
        active()
          ? current.current.insertResource(resource)
          : "The message can't be edited right now",
      focus: () => {
        if (active()) current.current.focus();
      },
    };
    const teams: InsertTeam | undefined = isBundledContribution(tool)
      ? (recipients, team) =>
          active()
            ? (current.current.insertTeam?.(recipients, team) ?? false)
            : false
      : undefined;
    return { commands, teams, lifetime };
  }, [tool, registry, generation]);
  useLayoutEffect(() => {
    if (lifetime.retired) return renew();
    lifetime.live = true;
    return () => {
      lifetime.live = false;
      lifetime.retired = true;
      lifetime.release?.();
      lifetime.release = undefined;
      for (const release of [...lifetime.holds]) release();
    };
  }, [lifetime]);
  // A tool turned off lets go of the toolbar too.
  useLayoutEffect(() => {
    if (props.disabled) for (const release of [...lifetime.holds]) release();
  }, [props.disabled, lifetime]);
  const opener = useTargetOpener(registry, tool);
  // A host that cannot attach withholds capture, so capture tools hide.
  const { capture, ...rest } = commands;
  const toolProps = {
    ...props,
    ...rest,
    ...(props.capture && capture ? { capture } : {}),
    ...opener,
  };
  const host = useComposerMenu();
  const anchor = useCallback(() => host?.anchor() ?? null, [host]);
  // Each hold ends once, by the tool or else when the tool unmounts, fails,
  // is removed or turned off, so a forgotten one can't freeze the toolbar.
  const hold = useCallback(() => {
    if (!host || lifetime.retired || current.current.disabled) return () => {};
    const release = host.hold();
    const once = () => {
      if (!lifetime.holds.delete(once)) return;
      release();
    };
    lifetime.holds.add(once);
    return once;
  }, [host, lifetime]);
  const Row = menu ? tool.menuComponent : undefined;
  if (Row)
    return (
      <Row {...toolProps} Row={ComposerMenuRow} anchor={anchor} hold={hold} />
    );
  const Tool = tool.component;
  return (
    <InsertTeamContext value={insertTeam && teams}>
      <Tool {...toolProps} />
    </InsertTeamContext>
  );
});
