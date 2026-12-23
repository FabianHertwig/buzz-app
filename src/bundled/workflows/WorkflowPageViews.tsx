import {
  Fragment,
  type Ref,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import {
  workflowPageViewOrder,
  type RegisteredWorkflowPageView,
  type WorkflowPageViewProps,
  type WorkflowPageViews,
} from "../../features/workflows/page-views";
import {
  ContributionBoundary,
  contributionKey,
} from "../../features/conversation/ContributionBoundary";
import { readView, writeView } from "../../shared/view-state";
import { Tabs } from "../../shared/design-system/ui/Tabs";

const none: readonly RegisteredWorkflowPageView[] = [];
const noViews = () => none;
const noSubscription = () => () => {};

function useRegisteredViews(registry: WorkflowPageViews | undefined) {
  // A service gives a new function on each read, which would resubscribe on
  // every render.
  const { subscribe, snapshot } = useMemo(
    () => ({
      subscribe: registry?.subscribe ?? noSubscription,
      snapshot: registry?.snapshot ?? noViews,
    }),
    [registry],
  );
  const registered = useSyncExternalStore(subscribe, snapshot, snapshot);
  return useMemo(
    () => [...registered].sort(workflowPageViewOrder),
    [registered],
  );
}

const CHOICE = "workflows:page-view";
const BUZZ_LIST = "";

/** The view to show in place of Buzz's rows, if any. The choice stays saved
 * while its plugin is off or failing, so the view returns with it. */
export function useWorkflowPageViews(
  registry: WorkflowPageViews | undefined,
  scope: string,
) {
  const views = useRegisteredViews(registry);
  const [choice, setChoice] = useState(() =>
    readView<unknown>(scope, CHOICE, BUZZ_LIST),
  );
  // Held by registration: a restarted or updated plugin gets another try.
  const [failed, setFailed] = useState<RegisteredWorkflowPageView>();
  const chosen = views.find((view) => view.key === choice);
  return {
    views,
    shown: chosen === failed ? undefined : chosen,
    failed: chosen && chosen === failed ? chosen : undefined,
    fail: setFailed,
    choose(key: string) {
      setChoice(key);
      setFailed(undefined);
      writeView(scope, CHOICE, key);
    },
  };
}

export function WorkflowViewSwitcher({
  views,
  shown,
  onChoose,
}: {
  views: readonly RegisteredWorkflowPageView[];
  shown: RegisteredWorkflowPageView | undefined;
  onChoose: (key: string) => void;
}) {
  return (
    <div className="workflow-view-switcher">
      <Tabs
        variant="panel"
        size="sm"
        label="Workflow views"
        value={shown?.key ?? BUZZ_LIST}
        items={[
          { value: BUZZ_LIST, label: "Workflows" },
          ...views.map((view) => ({ value: view.key, label: view.title })),
        ]}
        onValueChange={onChoose}
        // Buzz's list can stand in for a failed choice; choosing it keeps it.
        onReselect={onChoose}
      />
    </div>
  );
}

export function WorkflowViewContent({
  view,
  ref,
  onFail,
  ...props
}: WorkflowPageViewProps & {
  view: RegisteredWorkflowPageView;
  ref: Ref<HTMLElement>;
  onFail: (view: RegisteredWorkflowPageView) => void;
}) {
  const View = view.component;
  return (
    <section ref={ref} aria-label={view.title} tabIndex={-1}>
      <ContributionBoundary
        key={contributionKey(view)}
        fallback={null}
        onFailedChange={(failed) => failed && onFail(view)}
      >
        <View {...props} />
      </ContributionBoundary>
    </section>
  );
}

/** Every view's page badge, for the page's entry in navigation. */
export function WorkflowViewBadges({
  registry,
}: {
  registry: WorkflowPageViews | undefined;
}) {
  const views = useRegisteredViews(registry).filter((view) => view.pageBadge);
  return (
    views.length > 0 && (
      <span className="workflow-view-badges">
        {views.map((view) => {
          const Badge = view.pageBadge;
          return (
            Badge && (
              <Fragment key={contributionKey(view)}>
                <ContributionBoundary fallback={null}>
                  <Badge />
                </ContributionBoundary>
                {/* Not drawn, but keeps the page's accessible name in words. */}{" "}
              </Fragment>
            )
          );
        })}
      </span>
    )
  );
}
