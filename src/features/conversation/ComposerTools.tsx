import { isBundledContribution } from "../../plugins/provenance";
import {
  memo,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { Contribution } from "../../plugins/contributions";
import type {
  ComposerTool,
  ComposerToolProps,
  ContributionReader,
  TargetOpener,
} from "./contracts";
import { ContributionBoundary, contributionKey } from "./ContributionBoundary";
import { InsertTeamContext, type InsertTeam } from "./insert-team";
import { useTargetOpener } from "./opener";

type HostToolProps = Omit<ComposerToolProps, keyof TargetOpener> & {
  /** Reaches bundled tools alone, through `InsertTeamContext`. */
  insertTeam?: InsertTeam;
};

const order = (tool: ComposerTool) =>
  Number.isFinite(tool.order) ? (tool.order ?? 0) : 0;

export const ComposerTools = memo(function ComposerTools({
  registry,
  renderLeading,
  placement,
  ...props
}: HostToolProps & {
  registry: ContributionReader<ComposerTool>;
  /** Host layout for tools ordered before the default group; preserves DOM order. */
  renderLeading?: (tools: ReactNode) => ReactNode;
  /** The tools this instance draws: the tool row's, or those placed beside Send. */
  placement?: "send" | undefined;
}) {
  const tools = useSyncExternalStore(
    registry.subscribe,
    registry.snapshot,
    registry.snapshot,
  );
  // Activation/re-enable order must not shuffle the visual or keyboard order.
  const sorted = useMemo(
    () =>
      tools
        .filter((tool) => tool.placement === placement)
        .sort(
          (a, b) =>
            order(a) - order(b) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
        ),
    [tools, placement],
  );
  // Only bundled tools get the faces' overflow count.
  const { audience } = props;
  const sharedAudience = useMemo(() => {
    if (!audience || audience.overflow === undefined) return audience;
    const { overflow: _overflow, ...rest } = audience;
    return rest;
  }, [audience]);
  const render = (tool: Contribution<ComposerTool>) => (
    <ContributionBoundary
      key={contributionKey(tool)}
      fallback={<span role="status">{tool.title} unavailable</span>}
    >
      <OwnedTool
        tool={tool}
        registry={registry}
        {...props}
        audience={isBundledContribution(tool) ? audience : sharedAudience}
      />
    </ContributionBoundary>
  );
  if (!renderLeading) return sorted.map(render);
  return (
    <>
      {renderLeading(sorted.filter((tool) => order(tool) < 0).map(render))}
      {sorted.filter((tool) => order(tool) >= 0).map(render)}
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
  ...props
}: HostToolProps & {
  tool: Contribution<ComposerTool>;
  registry: ContributionReader<ComposerTool>;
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
    } = {
      live: false,
      retired: false,
      release: undefined,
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
    };
  }, [lifetime]);
  const opener = useTargetOpener(registry, tool);
  const Tool = tool.component;
  // A host that cannot attach withholds capture, so capture tools hide.
  const { capture, ...rest } = commands;
  return (
    <InsertTeamContext value={insertTeam && teams}>
      <Tool
        {...props}
        {...rest}
        {...(props.capture && capture ? { capture } : {})}
        {...opener}
      />
    </InsertTeamContext>
  );
});
