import {
  AtIcon,
  ChatCircleIcon,
  CircleNotchIcon,
  LinkIcon,
  RobotIcon,
} from "../icons/index";
import {
  type HTMLAttributes,
  type ReactNode,
  type Ref,
  useSyncExternalStore,
} from "react";

import type { ChipAddress, ChipKind } from "../chips/address";
import {
  CHIP_KIND_TRIGGER,
  type ChipFace,
  chipFaces,
} from "../chips/faceResolver";

import { Avatar } from "./Avatar";
import { PreviewCard } from "./PreviewCard";

/**
 * The chip every inline reference draws through: an optional icon in a fixed
 * holder, a label, and an optional trailing part. `span` is inert; `button`
 * is an action, or a popover or preview trigger when passed as its `render`.
 * Kinds that know their data, such as `InlineChip`, compose it; composer
 * chips (folder, skill, plugin) render it directly.
 */
/** Every kind of inline chip: the addressable references and the composer's own. */
export type InlineChipKind = ChipKind | "folder" | "skill" | "plugin";

export type InlineChipFrameProps = Omit<
  HTMLAttributes<HTMLElement>,
  "children" | "className" | "style"
> & {
  as?: "span" | "button" | undefined;
  /** What the chip refers to. */
  kind?: InlineChipKind | undefined;
  state?: "resolved" | "unresolved" | "loading" | undefined;
  muted?: boolean | undefined;
  /** A person or agent chip that names the reader: the strong pairing. */
  self?: boolean | undefined;
  /** Artwork for the icon holder. The chip sizes it, whatever it draws. */
  icon?: ReactNode;
  label: ReactNode;
  trailing?: ReactNode;
  ref?: Ref<HTMLElement> | undefined;
};

export function InlineChipFrame({
  as = "span",
  kind,
  state,
  muted,
  self,
  icon,
  label,
  trailing,
  ref,
  ...rest
}: InlineChipFrameProps) {
  const props = {
    ...rest,
    "data-buzz-ui": "",
    className: "inline-chip",
    "data-kind": kind,
    "data-state": state,
    "data-muted": muted ? "" : undefined,
    "data-self": self ? "" : undefined,
  };
  const content = (
    <>
      {icon != null && icon !== false ? (
        <span className="inline-chip-icon" aria-hidden="true">
          {icon}
        </span>
      ) : null}
      <span className="inline-chip-label">{label}</span>
      {trailing}
    </>
  );
  return as === "button" ? (
    <button type="button" ref={ref as Ref<HTMLButtonElement>} {...props}>
      {content}
    </button>
  ) : (
    <span role="img" ref={ref as Ref<HTMLSpanElement>} {...props}>
      {content}
    </span>
  );
}

/**
 * A reference to a person, agent, channel, message, or link, shown inline in a
 * sentence. A resolved chip composes PreviewCard; `onActivate` is reserved for
 * a surface that owns an explicit persistent view.
 */

const KIND_ICON: Partial<Record<ChipKind, typeof LinkIcon>> = {
  message: ChatCircleIcon,
  link: LinkIcon,
};

/** Subscribes to face changes so a rename repaints without a document edit. */
function useChipFace(address: ChipAddress, face?: ChipFace): ChipFace {
  return useSyncExternalStore(
    (listener) => (face ? () => {} : chipFaces.subscribe(listener)),
    () => face ?? chipFaces.get(address),
    () => face ?? chipFaces.get(address),
  );
}

export function InlineChip({
  address,
  face: suppliedFace,
  qualifier,
  interactive = true,
  muted,
  onActivate,
}: {
  address: ChipAddress;
  /** Scoped display data supplied by a host that already owns identity lookup. */
  face?: ChipFace;
  /** Optional host-owned distinction; never part of the address or authored name. */
  qualifier?:
    | { text: string; accessibleLabel: string; reveal?: boolean }
    | undefined;
  /**
   * An inert rendering for places where even a preview would compete with the
   * surrounding interaction, such as a future editable document boundary.
   */
  interactive?: boolean;
  /**
   * A person or agent the message names without reaching them, such as
   * someone outside the channel who won't be notified. Says why to readers
   * who can't see the quieter chip.
   */
  muted?: string | undefined;
  /** An explicit owner-provided action; previews never imply a deep-open. */
  onActivate?: (address: ChipAddress) => void;
}) {
  const face = useChipFace(address, suppliedFace);
  const Icon = KIND_ICON[address.kind];
  const kind = accessibleKind(address.kind);
  const label = <InlineChipLabel kind={address.kind} face={face} />;
  const trailing = qualifier ? (
    <span
      className="inline-chip-qualifier"
      data-reveal={qualifier.reveal || undefined}
    >
      <span>{` ${qualifier.text}`}</span>
    </span>
  ) : null;

  const accessibleName = face.loading
    ? `Resolving mention ${face.label}`
    : face.resolved
      ? `${kind} ${face.label}${qualifier ? `, ${qualifier.accessibleLabel}` : ""}${muted ? `, ${muted}` : ""}`
      : `Unresolved ${kind.toLowerCase()}`;
  const state = face.loading
    ? "loading"
    : face.resolved
      ? "resolved"
      : "unresolved";

  // An unresolved or still-resolving reference has nothing truthful to preview
  // or open. A chip that invites an action and does nothing is worse than an
  // inert reference.
  const frame = {
    kind: address.kind,
    state,
    muted: !!muted,
    icon: Icon ? <Icon /> : undefined,
    label,
    trailing,
    "aria-label": accessibleName,
  } as const;
  if (!interactive || !face.resolved || face.loading) {
    return <InlineChipFrame {...frame} aria-busy={face.loading || undefined} />;
  }

  return (
    <PreviewCard
      trigger={
        <InlineChipFrame
          {...frame}
          as="button"
          onClick={() => onActivate?.(address)}
        />
      }
    >
      <span className="buzz-preview-card-kind text-body-sm text-tertiary">
        {kind}
      </span>
      <span className="buzz-preview-card-name text-body text-primary">
        {face.label}
      </span>
      {face.status ? (
        <span className="text-body-sm text-secondary">{face.status}</span>
      ) : null}
    </PreviewCard>
  );
}

/**
 * A chip's label: the kind's sigil, or a resolved identity's avatar in its
 * place, then the name. Shared by every surface that draws a person, agent or
 * channel reference, so a name reads the same written or sent.
 */
export function InlineChipLabel({
  kind,
  face,
}: {
  kind: ChipKind;
  face: Pick<ChipFace, "label" | "avatarUrl" | "loading" | "resolved">;
}) {
  const trigger = CHIP_KIND_TRIGGER[kind];
  // A resolved identity's avatar takes the sigil's place; a loading chip keeps
  // the sigil so its spinner has a box to borrow.
  const avatar =
    (kind === "person" || kind === "agent") && face.resolved && !face.loading
      ? face.avatarUrl
      : undefined;
  return (
    <>
      {avatar ? (
        <>
          {/* The sigil stays in the chip's text, as without an avatar. */}
          <span className="sr-only">{trigger}</span>
          <span className="inline-chip-avatar">
            <Avatar
              src={avatar}
              alt=""
              fallback={face.label}
              fallbackContent={
                kind === "agent" ? (
                  <RobotIcon aria-hidden="true" />
                ) : (
                  <AtIcon aria-hidden="true" />
                )
              }
              size="fill"
              shape={kind === "agent" ? "squircle" : "circle"}
            />
          </span>
        </>
      ) : trigger ? (
        // While the face resolves, a spinner borrows the sigil's box: the
        // glyph stays in the flow (painted transparent) so nothing shifts
        // when it returns. A kind without a sigil carries its icon instead.
        <span
          className="inline-chip-trigger"
          data-loading={face.loading || undefined}
        >
          {trigger}
          {face.loading ? (
            <CircleNotchIcon
              className="inline-chip-spinner"
              aria-hidden="true"
            />
          ) : null}
        </span>
      ) : null}
      {face.label}
    </>
  );
}

function accessibleKind(kind: ChipKind): string {
  if (kind === "channel") return "Channel";
  if (kind === "agent") return "Agent";
  if (kind === "message") return "Message";
  if (kind === "link") return "Link";
  return "Person";
}
