import { ACTIVITY_PAGE } from "./activity-context";
import { ActivityNavigationIcon } from "./ActivityNavigation";
import {
  cloneElement,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type ComponentType,
  type ReactElement,
} from "react";
import type {
  PagePreviewProps,
  RegisteredPage,
} from "../../features/pages/service";
import type { NavigationOpenOptions } from "../../features/navigation/controller";
import {
  ContributionBoundary,
  contributionKey,
} from "../../features/conversation/ContributionBoundary";
import { NavigationItem } from "../../shared/design-system/ui/NavigationItem";
import { PageIcon } from "./PageIcon";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { BestieUnreadBadge, usePagePresentation } from "./BestieNavigation";
import {
  PopoverPopup,
  PopoverRoot,
  PopoverTrigger,
} from "../../shared/design-system/ui/Popover";
import {
  ContextMenuRoot,
  ContextMenuTrigger,
  MenuIcon,
  MenuItem,
  MenuPopup,
} from "../../shared/design-system/ui/Menu";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import {
  PinFilledIcon,
  PinIcon,
  PinOffIcon,
} from "../../shared/design-system/icons";
import { EmptyBestieAvatar } from "../../bundled/bestie/EmptyBestieAvatar";
import styles from "./PageNavigation.module.css";

export type PageStickyPins = Readonly<{
  isPinned(pageKey: string): boolean;
  toggle(pageKey: string): void;
}>;

export function PageNavigation({
  pages,
  selected,
  onSelect,
  previews = false,
  stickyPins,
}: {
  pages: readonly RegisteredPage[];
  selected: string;
  onSelect(key: string, options?: Pick<NavigationOpenOptions, "focus">): void;
  /** Show inactive page previews in this navigation surface on hover-capable devices. */
  previews?: boolean;
  /** Allow pinning page rows to stay visible above the scrolling sidebar. */
  stickyPins?: PageStickyPins | undefined;
}) {
  const presentation = usePagePresentation();
  const hover = useHoverPointer();
  const previewed = (page: RegisteredPage) =>
    previews && hover && page.key !== selected;
  return pages.map((page) => {
    const { label, icon, image, avatar, placeholder } = presentation(page);
    const Badge = page.badge;
    const badge = Badge && (
      <ContributionBoundary key={contributionKey(page)} fallback={null}>
        <Badge />
      </ContributionBoundary>
    );
    const select = () => {
      onSelect(page.key);
      document.getElementById("main-content")?.focus({ preventScroll: true });
    };
    const pageIcon = placeholder ? (
      <EmptyBestieAvatar key={page.key} compact />
    ) : avatar ? (
      <Avatar
        key={page.key}
        src={avatar.src}
        alt=""
        fallback={label}
        shape={avatar.shape}
        size="compact"
      />
    ) : page.key === ACTIVITY_PAGE ? (
      <ActivityNavigationIcon key={page.key}>
        <PageIcon icon={icon} image={image} size={16} strokeWidth={2.5} />
      </ActivityNavigationIcon>
    ) : (
      <PageIcon
        key={page.key}
        icon={icon}
        image={image}
        size={16}
        strokeWidth={2.5}
      />
    );
    const item = (
      <NavigationItem
        key={page.key}
        onClick={select}
        selected={selected === page.key}
        label={label}
        variant="row"
        trailing={
          <>
            {badge}
            <BestieUnreadBadge pageKey={page.key} />
          </>
        }
        icon={<span className="shell-page-icon">{pageIcon}</span>}
      />
    );
    const row = page.preview ? (
      <PagePreview
        key={page.key}
        page={page}
        preview={page.preview}
        label={label}
        enabled={previewed(page)}
      >
        {item}
      </PagePreview>
    ) : (
      item
    );
    if (!stickyPins) return row;
    return (
      <PinnablePageRow
        key={page.key}
        pageKey={page.key}
        label={label}
        pinned={stickyPins.isPinned(page.key)}
        onToggle={() => stickyPins.toggle(page.key)}
      >
        {row}
      </PinnablePageRow>
    );
  });
}

function PinnablePageRow({
  pageKey,
  label,
  pinned,
  onToggle,
  children,
}: {
  pageKey: string;
  label: string;
  pinned: boolean;
  onToggle: () => void;
  children: ReactElement;
}) {
  const [active, setActive] = useState(false);
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelLeave = () => {
    if (leaveTimer.current !== null) {
      clearTimeout(leaveTimer.current);
      leaveTimer.current = null;
    }
  };
  useEffect(
    () => () => {
      if (leaveTimer.current !== null) {
        clearTimeout(leaveTimer.current);
      }
    },
    [],
  );
  const enter = () => {
    cancelLeave();
    setActive(true);
  };
  const leave = (event: {
    currentTarget: EventTarget & HTMLDivElement;
    relatedTarget: EventTarget | null;
  }) => {
    if (
      event.relatedTarget instanceof Node &&
      event.currentTarget.contains(event.relatedTarget)
    ) {
      return;
    }
    cancelLeave();
    leaveTimer.current = setTimeout(() => {
      leaveTimer.current = null;
      setActive(false);
    }, 0);
  };
  const pinLabel = pinned ? `Unpin ${label} from top` : `Pin ${label} to top`;
  return (
    <ContextMenuRoot>
      <ContextMenuTrigger
        render={
          // biome-ignore lint/a11y/noStaticElementInteractions: Tracks hover and focus to reveal the row's pin action button.
          <div
            className={styles.pageRow}
            data-page-pin-row={pageKey}
            data-page-pinned={pinned || undefined}
            onMouseOver={enter}
            onMouseOut={leave}
            onFocus={enter}
            onBlur={leave}
          />
        }
      >
        {children}
        {active && (
          <IconButton
            size="compact"
            data-page-pin-action=""
            aria-label={pinLabel}
            title={pinned ? "Unpin from top" : "Pin to top"}
            aria-pressed={pinned}
            icon={
              pinned ? (
                <PinFilledIcon size={15} aria-hidden="true" />
              ) : (
                <PinIcon size={15} aria-hidden="true" />
              )
            }
            onClick={(event) => {
              event.stopPropagation();
              onToggle();
            }}
          />
        )}
      </ContextMenuTrigger>
      <MenuPopup aria-label={`Actions for ${label}`}>
        <MenuItem onClick={onToggle}>
          <MenuIcon>
            {pinned ? <PinOffIcon size={14} /> : <PinIcon size={14} />}
          </MenuIcon>
          {pinned ? "Unpin from top" : "Pin to top"}
        </MenuItem>
      </MenuPopup>
    </ContextMenuRoot>
  );
}

const hoverQuery = "(hover: hover) and (pointer: fine)";
function useHoverPointer() {
  const [hover, setHover] = useState(
    () => window.matchMedia?.(hoverQuery).matches ?? false,
  );
  useEffect(() => {
    const query = window.matchMedia?.(hoverQuery);
    if (!query) return;
    const update = () => setHover(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return hover;
}

/** The shell owns a preview's trigger, timing, placement and dismissal; the
 * page supplies only the content. */
function PagePreview({
  page,
  preview: Preview,
  label,
  enabled,
  children,
}: {
  page: RegisteredPage;
  preview: ComponentType<PagePreviewProps>;
  label: string;
  enabled: boolean;
  children: ReactElement<ComponentProps<"button">>;
}) {
  const [open, setOpen] = useState(false);
  // Previews stay below the window header, in the workspace that holds the row.
  const [boundary, setBoundary] = useState<Element | null>(null);
  const actions =
    useRef<
      NonNullable<ComponentProps<typeof PopoverRoot>["actionsRef"]>["current"]
    >(null);
  useEffect(() => {
    if (enabled) return;
    if (open && actions.current) {
      handoff.current = true;
      actions.current.close();
    } else setOpen(false);
  }, [enabled, open]);
  // Content that opens something hands focus to it; Base UI would otherwise
  // return focus to this row after closing.
  const handoff = useRef(false);
  const popup = useRef<HTMLDivElement>(null);
  const close = () => {
    handoff.current = true;
    if (actions.current) actions.current.close();
    else setOpen(false);
  };
  const trigger = (
    <PopoverTrigger
      openOnHover={enabled ? "preview" : false}
      data-popup-preview={enabled ? "" : undefined}
      render={cloneElement(children, {
        // The row's own name is visible, so no system hint repeats it.
        title: undefined,
        "aria-haspopup": enabled ? "dialog" : undefined,
        "aria-expanded": enabled ? open : undefined,
      })}
    />
  );
  return (
    <PopoverRoot
      modal={false}
      open={enabled && open}
      actionsRef={actions}
      onOpenChange={(next, details) => {
        // Hover only: pressing the row selects the page instead, and Base UI's
        // useClick would otherwise mark openEvent as "click" on a closed
        // controlled popover and block subsequent hover previews. Closing
        // through actionsRef also clears any pending hover-rest timer and
        // blocks mousemove reopening until the pointer leaves and re-enters.
        if (next && (!enabled || details.reason === "trigger-press")) {
          details.cancel();
          if (details.reason === "trigger-press") {
            handoff.current = true;
            actions.current?.close();
          }
          return;
        }
        if (next) {
          handoff.current = false;
          setBoundary(details.trigger?.closest(".shell-workspace") ?? null);
        } else if (details.reason === "trigger-press") {
          handoff.current = true;
        }
        setOpen(next);
      }}
    >
      {/* Marked transient, so a conversation's default focus is not held back. */}
      {trigger}
      <PopoverPopup
        size="wide"
        padding="list"
        side="right"
        align="start"
        // 6px beside the row's hover background, lifted so the line under the
        // preview's header meets the background's top edge. Offsets ignore the
        // open animation's transform.
        sideOffset={6}
        collisionBoundary={boundary ?? undefined}
        alignOffset={() => {
          const header = popup.current?.querySelector("header");
          return header ? 1 - header.offsetTop - header.offsetHeight : 0;
        }}
        ref={popup}
        aria-label={label}
        finalFocus={() => !handoff.current}
      >
        <ContributionBoundary key={contributionKey(page)} fallback={null}>
          <Preview close={close} />
        </ContributionBoundary>
      </PopoverPopup>
    </PopoverRoot>
  );
}
