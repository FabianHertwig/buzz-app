import { type Context, Service } from "@deepseek-ai/cordis";
import type { ComponentType, ReactNode } from "react";
import {
  createContributions,
  type Contribution,
} from "../../plugins/contributions";
import type { WorkflowDefinition, WorkflowReference } from "./types";

/** One workflow that matches the page's filters, with what Buzz knows about it.
 * Description, not authority: Buzz's controls and the relay check every change. */
export type WorkflowPageItem = Readonly<{
  /** Unique and stable while the workflow exists. */
  key: string;
  /** The definition as read, including its unmodified text. */
  definition: WorkflowDefinition;
  channel: Readonly<{ id: string; name: string; archived: boolean }>;
  /** The name Buzz shows, including its words for a workflow without one. */
  name: string;
  /** Buzz's sentence for the trigger and steps, such as "On a schedule, send a
   * message." It has general words for a trigger or step Buzz doesn't know. */
  description: string;
  /** Undefined when Buzz can't read the configuration. */
  enabled: boolean | undefined;
  /** Whether the person is its author. Others can only view it. */
  canEdit: boolean;
  /** Whether a change or deletion isn't confirmed yet. */
  pending: boolean;
  /** Whether Buzz's details for it are open. */
  selected: boolean;
}>;

/** Buzz's controls for one workflow, for a view that places them itself. */
export type WorkflowControlParts = Readonly<{
  /** The on/off switch, or nothing when Buzz can't read the configuration. */
  toggle: ReactNode;
  /** Run now, the menu, and any action Buzz adds later. */
  actions: ReactNode;
  /** Short text such as "Deleting…", or nothing. */
  status: ReactNode;
}>;

export type WorkflowPageViewProps = Readonly<{
  /** At least one workflow, in no promised order. The list and its entries stay
   * the same objects until something in them changes. */
  items: readonly WorkflowPageItem[];
  /** Opens Buzz's details for a workflow in `items`, or closes them if they are
   * open. Does nothing for any other workflow or one being deleted. */
  open(workflow: WorkflowReference): void;
  /** Goes up each time someone presses the page's Refresh button. Buzz rereads
   * `items` itself; use this for anything else the view reads. */
  refreshRequest: number;
  /**
   * Buzz's on/off switch, Run now, menu and status for one of `items`, with
   * their confirmations and the reasons one is unavailable. Pass a function to
   * place every part of `WorkflowControlParts`; without one they share a line.
   * Render it once per workflow, beside rather than inside anything clickable.
   */
  Controls: ComponentType<{
    item: WorkflowPageItem;
    children?: ((parts: WorkflowControlParts) => ReactNode) | undefined;
  }>;
}>;

/**
 * Another way to list workflows on the Workflows page, beside Buzz's own list.
 *
 * The plugin owns the title, the page badge, and the rows: their order, grouping,
 * text and look. Buzz owns the rest of the page: the header, filters, notices,
 * empty states, details, editor, saving and permissions. It also owns the view
 * switcher, its order (Buzz's list first, then views by contribution key) and
 * which view is shown, and remembers the person's choice on this device.
 *
 * Buzz mounts `component` in place of its rows only while the view is chosen
 * and a workflow matches the filters. If the view throws while rendering, or
 * its plugin stops, Buzz's rows show instead.
 */
export type WorkflowPageView = Readonly<{
  /** Unique within the plugin. */
  id: string;
  /** The view's visible label and accessible name. */
  title: string;
  /** Grows with its content; the page scrolls it below the filters. */
  component: ComponentType<WorkflowPageViewProps>;
  /** Drawn beside the Workflows page in navigation, not on the view's tab, also
   * while the page is closed; return `null` for none. Badges of several views show in
   * contribution key order. One that throws draws nothing. */
  pageBadge?: ComponentType | undefined;
}>;

export type RegisteredWorkflowPageView = Contribution<WorkflowPageView>;

export type WorkflowPageViews = Readonly<{
  /** Adds a view while the plugin runs. Throws on an invalid view or a
   * repeated `id`. Returns a function that removes it sooner. */
  register(view: WorkflowPageView): () => void;
  /** Every running plugin's views, in registration order. */
  snapshot(): readonly RegisteredWorkflowPageView[];
  subscribe(listener: () => void): () => void;
}>;

const isWorkflowPageView = (view: WorkflowPageView) =>
  !!view &&
  typeof view.id === "string" &&
  /^[a-z0-9][a-z0-9._-]*$/.test(view.id) &&
  typeof view.title === "string" &&
  !!view.title.trim() &&
  typeof view.component === "function" &&
  (view.pageBadge === undefined || typeof view.pageBadge === "function");

/** Contribution key order, so enable order never decides. */
export const workflowPageViewOrder = (
  a: RegisteredWorkflowPageView,
  b: RegisteredWorkflowPageView,
) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

export class WorkflowPageViewsService
  extends Service
  implements WorkflowPageViews
{
  private readonly views;

  constructor(ctx: Context) {
    super(ctx, "workflowPageViews");
    this.views = createContributions<WorkflowPageView>(ctx);
  }

  snapshot = () => this.views.snapshot();
  subscribe = (listener: () => void) => this.views.subscribe(listener);

  register(view: WorkflowPageView) {
    if (!isWorkflowPageView(view))
      throw new Error(
        "A Workflows page view needs an id, a title and a React component function",
      );
    return this.views.register(this.ctx, { ...view, title: view.title.trim() });
  }
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    /** Read with `ctx.reflect.get("workflowPageViews")` on older hosts. */
    workflowPageViews?: WorkflowPageViews;
  }
}
