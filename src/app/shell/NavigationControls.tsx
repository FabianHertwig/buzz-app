import { IconButton } from "../../shared/design-system/ui/IconButton";
import {
  Suspense,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Ref,
} from "react";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  DotsThreeIcon,
} from "../../shared/design-system/icons/index";
import type { Navigation } from "../../features/navigation/controller";
import type {
  NavigationToolbarService,
  RegisteredNavigationToolbarControl,
} from "../../features/navigation/toolbar";
import {
  MenuItem,
  MenuPopup,
  MenuRoot,
  MenuTrigger,
} from "../../shared/design-system/ui/Menu";
import {
  PopoverPopup,
  PopoverRoot,
  PopoverTitle,
  PopoverTrigger,
} from "../../shared/design-system/ui/Popover";
import { LoadingRegion } from "../../shared/design-system/ui/LoadingRegion";
import {
  ContributionBoundary,
  contributionKey,
} from "../../features/conversation/ContributionBoundary";

export function createToolbarRoom() {
  let snapshot = { available: 0, buttonWidth: 0 };
  const listeners = new Set<() => void>();
  return {
    snapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    measure(available: number, buttonWidth: number) {
      if (
        snapshot.available === available &&
        snapshot.buttonWidth === buttonWidth
      )
        return;
      snapshot = { available, buttonWidth };
      for (const listener of listeners) listener();
    },
  };
}

type FreezeSlots = () => () => void;

function useFrozenSlots(open: boolean, freezeSlots: FreezeSlots) {
  useLayoutEffect(() => {
    if (open) return freezeSlots();
  }, [open, freezeSlots]);
}

export function NavigationHistoryControls({
  navigation,
  forwardRef,
}: {
  navigation: Navigation;
  forwardRef: Ref<HTMLButtonElement>;
}) {
  const canGoBack = useSyncExternalStore(
    navigation.subscribe,
    () => navigation.snapshot().canGoBack,
  );
  const canGoForward = useSyncExternalStore(
    navigation.subscribe,
    () => navigation.snapshot().canGoForward,
  );
  return (
    <nav
      className="flex shrink-0 items-center gap-0"
      aria-label="Navigation history"
    >
      <IconButton
        hint="familiar"
        type="button"
        variant="ghost"
        aria-label="Go back"
        title="Go back"
        disabled={!canGoBack}
        onClick={navigation.back}
        icon={<ArrowLeftIcon size={16} aria-hidden="true" />}
      />
      <IconButton
        hint="familiar"
        type="button"
        variant="ghost"
        ref={forwardRef}
        aria-label="Go forward"
        title="Go forward"
        disabled={!canGoForward}
        onClick={navigation.forward}
        icon={<ArrowRightIcon size={16} aria-hidden="true" />}
      />
    </nav>
  );
}

function ControlIcon({ entry }: { entry: RegisteredNavigationToolbarControl }) {
  return (
    <span
      aria-hidden="true"
      inert
      className="grid size-4 shrink-0 place-items-center overflow-hidden"
    >
      <ContributionBoundary fallback={null}>
        <Suspense fallback={null}>{entry.icon}</Suspense>
      </ContributionBoundary>
    </span>
  );
}

function ControlContent({
  entry,
  close,
}: {
  entry: RegisteredNavigationToolbarControl;
  close(): void;
}) {
  return (
    <ContributionBoundary
      fallback={
        <p role="status">This plugin could not open its toolbar panel.</p>
      }
    >
      <Suspense
        fallback={
          <LoadingRegion pending label="Loading plugin panel">
            {null}
          </LoadingRegion>
        }
      >
        <entry.content close={close} />
      </Suspense>
    </ContributionBoundary>
  );
}

function InlineControl({
  entry,
  freezeSlots,
}: {
  entry: RegisteredNavigationToolbarControl;
  freezeSlots: FreezeSlots;
}) {
  const [open, setOpen] = useState(false);
  useFrozenSlots(open, freezeSlots);
  return (
    <PopoverRoot open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <IconButton
            hint="familiar"
            variant="ghost"
            aria-label={entry.title}
            title={entry.title}
            icon={<ControlIcon entry={entry} />}
          />
        }
      />
      <PopoverPopup size="fit">
        <PopoverTitle>{entry.title}</PopoverTitle>
        {open && <ControlContent entry={entry} close={() => setOpen(false)} />}
      </PopoverPopup>
    </PopoverRoot>
  );
}

const overflowLabel = "More plugin controls";
const toolbarOrder = new Intl.Collator("en", { numeric: true });

function OverflowControls({
  entries,
  freezeSlots,
}: {
  entries: readonly RegisteredNavigationToolbarControl[];
  freezeSlots: FreezeSlots;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [selected, setSelected] =
    useState<RegisteredNavigationToolbarControl>();
  const entry = selected && entries.includes(selected) ? selected : undefined;
  // Moving a control inline closes its panel until the user opens it again.
  if (selected && !entry) setSelected(undefined);
  const [menuOpen, setMenuOpen] = useState(false);
  useFrozenSlots(menuOpen || !!entry, freezeSlots);
  return (
    <>
      <MenuRoot modal={false} open={menuOpen} onOpenChange={setMenuOpen}>
        <MenuTrigger
          render={
            <IconButton
              ref={trigger}
              hint="familiar"
              variant="ghost"
              aria-label={overflowLabel}
              title={overflowLabel}
              icon={<DotsThreeIcon size={16} aria-hidden="true" />}
            />
          }
        />
        <MenuPopup aria-label={overflowLabel} finalFocus={() => !entry}>
          {entries.map((item) => (
            <MenuItem
              key={contributionKey(item)}
              label={item.title}
              onClick={() => setSelected(item)}
            >
              <ControlIcon entry={item} />
              {item.title}
            </MenuItem>
          ))}
        </MenuPopup>
      </MenuRoot>
      <PopoverRoot
        open={!!entry}
        onOpenChange={(open) => {
          if (!open) setSelected(undefined);
        }}
      >
        <PopoverPopup
          anchor={trigger}
          initialFocus
          finalFocus={trigger}
          size="fit"
        >
          {entry && <PopoverTitle>{entry.title}</PopoverTitle>}
          {entry && (
            <ControlContent
              key={contributionKey(entry)}
              entry={entry}
              close={() => setSelected(undefined)}
            />
          )}
        </PopoverPopup>
      </PopoverRoot>
    </>
  );
}

export function PluginNavigationControls({
  controls,
  ref,
  room,
}: {
  controls: NavigationToolbarService;
  ref?: Ref<HTMLDivElement> | undefined;
  room: ReturnType<typeof createToolbarRoom>;
}) {
  const snapshot = useSyncExternalStore(controls.subscribe, controls.snapshot);
  const entries = useMemo(
    () =>
      [...snapshot].sort(
        (a, b) =>
          toolbarOrder.compare(a.key, b.key) ||
          a.key.localeCompare(b.key, "en"),
      ),
    [snapshot],
  );
  const { available, buttonWidth } = useSyncExternalStore(
    room.subscribe,
    room.snapshot,
  );
  const fitting = buttonWidth
    ? Math.max(0, Math.floor(available / buttonWidth))
    : 0;
  const [frozen, setFrozen] = useState<{ slots: number; users: number }>();
  const slots = frozen?.slots ?? fitting;
  // A resize must not remove the trigger of an open popover or menu.
  const freezeSlots = useCallback(() => {
    setFrozen((current) => ({
      slots: current?.slots ?? slots,
      users: (current?.users ?? 0) + 1,
    }));
    return () =>
      setFrozen((current) =>
        current && current.users > 1
          ? { ...current, users: current.users - 1 }
          : undefined,
      );
  }, [slots]);
  if (entries.length === 0) return null;
  // Count the shared overflow trigger as a slot whenever any control needs it.
  const inline =
    entries.length <= slots ? entries.length : Math.max(0, slots - 1);
  return (
    // biome-ignore lint/a11y/useSemanticElements: This groups toolbar controls without form semantics.
    <div
      ref={ref}
      role="group"
      aria-label="Plugin controls"
      className="shell-plugin-navigation flex min-w-0 shrink-0 items-center"
    >
      {entries.slice(0, inline).map((entry) => (
        <InlineControl
          key={contributionKey(entry)}
          entry={entry}
          freezeSlots={freezeSlots}
        />
      ))}
      {inline < entries.length && (
        <OverflowControls
          entries={entries.slice(inline)}
          freezeSlots={freezeSlots}
        />
      )}
    </div>
  );
}
