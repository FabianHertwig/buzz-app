import type { ReactNode, Ref } from "react";
import styles from "./Channels.module.css";

/**
 * The surface every sidebar card shares, titled or not: what drops and drags
 * find it by, and how it shows a landing drop or its own move.
 */
export function SidebarCardFrame({
  sectionKey,
  dropRef,
  dropTarget = false,
  dropEdge,
  dragging = false,
  menuOpen = false,
  headerless = false,
  unpadded = false,
  onFocusChange,
  children,
}: {
  sectionKey: string;
  dropRef?: Ref<HTMLDivElement> | undefined;
  /** A dragged row would land in this card. */
  dropTarget?: boolean;
  /** Where a dragged card would land relative to this one. */
  dropEdge?: "before" | "after" | undefined;
  /** This card is the one moving. */
  dragging?: boolean;
  menuOpen?: boolean;
  /** The card draws no title row: its body is the whole card. */
  headerless?: boolean;
  /** The card body sits flush against the card's rounded edges with no host inset padding. */
  unpadded?: boolean;
  /** Focus entered (true) or left (false) the card or anything it renders,
   * portaled menus and dialogs included. */
  onFocusChange?: ((focused: boolean) => void) | undefined;
  children: ReactNode;
}) {
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: observes focus within the card; it takes no input of its own.
    <div
      ref={dropRef}
      className={styles.channelSection}
      data-sidebar-card=""
      data-sidebar-section={sectionKey}
      data-sidebar-headerless={headerless || undefined}
      data-sidebar-unpadded={unpadded || undefined}
      data-drop-target={dropTarget || undefined}
      data-drop-edge={dropEdge}
      data-section-dragging={dragging || undefined}
      data-menu-open={menuOpen || undefined}
      onFocus={onFocusChange && (() => onFocusChange(true))}
      onBlur={onFocusChange && (() => onFocusChange(false))}
    >
      {children}
    </div>
  );
}
