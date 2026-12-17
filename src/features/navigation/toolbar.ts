import { type Context, Service } from "@deepseek-ai/cordis";
import { isValidElement, type ComponentType, type ReactElement } from "react";
import {
  createContributions,
  type Contribution,
} from "../../plugins/contributions";

export type NavigationToolbarContentProps = Readonly<{ close(): void }>;

export type NavigationToolbarControl = Readonly<{
  id: string;
  title: string;
  icon: ReactElement;
  content: ComponentType<NavigationToolbarContentProps>;
}>;

export type NavigationToolbar = Readonly<{
  register(control: NavigationToolbarControl): () => void;
}>;

export type RegisteredNavigationToolbarControl =
  Contribution<NavigationToolbarControl>;

export class NavigationToolbarService
  extends Service
  implements NavigationToolbar
{
  private readonly controls;

  constructor(ctx: Context) {
    super(ctx, "navigationToolbar");
    this.controls = createContributions<NavigationToolbarControl>(ctx);
  }

  snapshot = () => this.controls.snapshot();
  subscribe = (listener: () => void) => this.controls.subscribe(listener);

  register(control: NavigationToolbarControl) {
    if (
      !control ||
      typeof control.id !== "string" ||
      !/^[a-z0-9][a-z0-9._-]*$/.test(control.id) ||
      typeof control.title !== "string" ||
      !control.title.trim() ||
      !isValidElement(control.icon) ||
      typeof control.content !== "function"
    )
      throw new Error(
        "A navigation control needs an id, title, icon and popover content",
      );
    return this.controls.register(this.ctx, {
      ...control,
      title: control.title.trim(),
    });
  }
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    /** Read with `ctx.reflect.get("navigationToolbar")` on older hosts. */
    navigationToolbar?: NavigationToolbar;
  }
}
