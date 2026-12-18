import { Button as BaseButton } from "@base-ui/react/button";
import {
  useId,
  type ComponentProps,
  type MouseEvent,
  type ReactNode,
} from "react";
import {
  bool,
  fn,
  node,
  oneOf,
  pluginProps,
  type RawProps,
  str,
} from "../plugin-props";

type ControlLabel = {
  "aria-labelledby": string;
  "aria-describedby"?: string | undefined;
};

type PreferenceRowBaseProps = {
  id?: string;
  variant?: "default" | "search";
  tone?: "default" | "danger";
  icon?: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  accessibleTitle?: string | undefined;
  disabled?: boolean | undefined;
};

type StaticPreferenceRowProps = PreferenceRowBaseProps & {
  onClick?: undefined;
  trailing?: ReactNode | ((label: ControlLabel) => ReactNode);
  /** Inline error or status rendered across the bottom of the row. */
  feedback?: ReactNode;
  /** Associate the title with a switch, checkbox, or other labelled input. */
  controlId?: string;
  loading?: never;
  "aria-label"?: never;
  "aria-description"?: never;
  "aria-haspopup"?: never;
  "aria-busy"?: never;
};

type ActionPreferenceRowProps = PreferenceRowBaseProps & {
  onClick: (event: MouseEvent<HTMLButtonElement>) => void;
  trailing?: ReactNode;
  feedback?: never;
  controlId?: never;
  loading?: boolean | undefined;
  "aria-label"?: string | undefined;
  "aria-description"?: string | undefined;
  "aria-haspopup"?: ComponentProps<"button">["aria-haspopup"];
  "aria-busy"?: ComponentProps<"button">["aria-busy"];
};

export type PreferenceRowProps =
  | StaticPreferenceRowProps
  | ActionPreferenceRowProps;

/** Shared settings layout. Trailing controls own their state; pass `onClick` for a whole-row action. */
export function PreferenceRow(props: PreferenceRowProps) {
  const {
    id: rowId,
    variant = "default",
    tone = "default",
    icon,
    title,
    subtitle,
    accessibleTitle,
    disabled = false,
  } = props;
  const id = useId();
  const titleId = `${id}-title`;
  const subtitleId = subtitle ? `${id}-subtitle` : undefined;
  if (props.onClick) {
    const {
      onClick,
      trailing,
      loading = false,
      "aria-label": ariaLabel,
      "aria-description": ariaDescription,
      "aria-haspopup": ariaHasPopup,
      "aria-busy": ariaBusy,
    } = props;
    return (
      <BaseButton
        id={rowId}
        type="button"
        data-buzz-ui=""
        className="buzz-preference-row buzz-preference-row-action"
        data-variant={variant}
        data-tone={tone === "danger" ? "danger" : undefined}
        data-disabled={disabled || loading || undefined}
        data-loading={loading || undefined}
        data-has-icon={icon ? "" : undefined}
        disabled={disabled || loading}
        aria-label={ariaLabel ?? accessibleTitle}
        aria-description={ariaDescription}
        aria-haspopup={ariaHasPopup}
        aria-busy={loading || ariaBusy || undefined}
        onClick={(event) => {
          if (disabled || loading) {
            event.preventDefault();
            return;
          }
          onClick(event);
        }}
      >
        {icon && (
          <span className="buzz-preference-row-icon" aria-hidden="true">
            {icon}
          </span>
        )}
        <span className="buzz-preference-row-content">
          <span id={titleId} className="buzz-preference-row-label">
            {title}
          </span>
          {subtitle && (
            <span id={subtitleId} className="buzz-preference-row-description">
              {subtitle}
            </span>
          )}
        </span>
        {trailing != null && (
          <span className="buzz-preference-row-trailing">{trailing}</span>
        )}
      </BaseButton>
    );
  }
  const { controlId, feedback, trailing } = props;
  const trailingContent =
    typeof trailing === "function"
      ? trailing({
          "aria-labelledby": titleId,
          "aria-describedby": subtitleId,
        })
      : trailing;
  const Title = controlId && variant !== "search" ? "label" : "div";
  return (
    <div
      id={rowId}
      data-buzz-ui=""
      className="buzz-preference-row"
      data-variant={variant}
      data-tone={tone === "danger" ? "danger" : undefined}
      data-disabled={disabled || undefined}
      data-has-icon={icon ? "" : undefined}
    >
      {icon && (
        <span className="buzz-preference-row-icon" aria-hidden="true">
          {icon}
        </span>
      )}
      <div className="buzz-preference-row-content">
        <Title
          id={titleId}
          className="buzz-preference-row-label"
          htmlFor={controlId}
          aria-label={accessibleTitle}
        >
          {title}
        </Title>
        {subtitle && (
          <span id={subtitleId} className="buzz-preference-row-description">
            {subtitle}
          </span>
        )}
      </div>
      {trailingContent != null && (
        <div className="buzz-preference-row-trailing">{trailingContent}</div>
      )}
      {feedback && (
        <div className="buzz-preference-row-feedback">{feedback}</div>
      )}
    </div>
  );
}

/** `onClick` makes the row one button, which takes no feedback or control. */
const clickable = (props: RawProps) => fn(props.onClick) !== undefined;
const still = (props: RawProps) => !clickable(props);

export const plugin = pluginProps<PreferenceRowProps>()({
  title: node,
  subtitle: node,
  icon: node,
  trailing: node,
  tone: oneOf("default", "danger").or("default"),
  disabled: bool.or(false),
  onClick: fn,
  loading: bool.or(false).when(clickable),
  "aria-label": str.when(clickable),
  feedback: node.when(still),
  controlId: str.when(still),
});
