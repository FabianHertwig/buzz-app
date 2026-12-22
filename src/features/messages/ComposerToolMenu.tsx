import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";
import {
  ComposerMenuContext,
  type ComposerMenuHost,
} from "../conversation/composer-menu";
import {
  DotsThreeIcon,
  PaperclipIcon,
  PuzzleIcon,
  TextAaIcon,
} from "../../shared/design-system/icons";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import {
  MenuIcon,
  MenuItem,
  MenuPopup,
  MenuRoot,
  MenuSection,
  MenuTrigger,
} from "../../shared/design-system/ui/Menu";
import type { FoldedFormatting } from "./ComposerFormattingTools";
import type { InstalledButton } from "./useInstalledTools";

/** Attach as a row of the folded toolbar's menu. */
export function AttachRow({
  disabled,
  open,
}: Readonly<{ disabled: boolean; open(): void }>) {
  return (
    <MenuItem disabled={disabled} onClick={open}>
      <MenuIcon>
        <PaperclipIcon size={16} />
      </MenuIcon>
      Attach files
    </MenuItem>
  );
}

/** An installed plugin's tool in the folded toolbar's menu: it only draws its
 * own buttons, so the host gives each a row that `press`es it, named by the
 * tool and, of several, the button. */
export function InstalledToolRows({
  title,
  buttons,
  press,
}: Readonly<{
  title: string;
  buttons: readonly InstalledButton[];
  press(button: HTMLElement): void;
}>) {
  const keys = useRef(new WeakMap<HTMLElement, number>());
  const last = useRef(0);
  const keyOf = (element: HTMLElement) => {
    const known = keys.current.get(element);
    if (known) return known;
    last.current += 1;
    keys.current.set(element, last.current);
    return last.current;
  };
  const row = (label: string, button?: InstalledButton) => (
    <MenuItem
      key={button ? keyOf(button.element) : "none"}
      label={label}
      disabled={!button || button.disabled}
      onClick={() => {
        // The menu hands focus back to its button first.
        if (button) requestAnimationFrame(() => press(button.element));
      }}
    >
      <MenuIcon>
        <PuzzleIcon size={16} />
      </MenuIcon>
      {label}
    </MenuItem>
  );
  if (buttons.length < 2) return row(title, buttons[0]);
  return buttons.map((button) =>
    row(
      button.name && button.name.toLowerCase() !== title.toLowerCase()
        ? `${title}: ${button.name}`
        : title,
      button,
    ),
  );
}

/** Formatting as a row of the folded toolbar's menu. */
export function FormattingRow({
  formatting,
}: {
  formatting: FoldedFormatting;
}) {
  return (
    <MenuItem
      disabled={formatting.disabled}
      onClick={(event) => {
        const keyboard = event.detail === 0;
        // The menu hands focus back to its button first.
        requestAnimationFrame(() => formatting.open(keyboard));
      }}
    >
      <MenuIcon>
        <TextAaIcon size={16} />
      </MenuIcon>
      Formatting
    </MenuItem>
  );
}

/**
 * The menu a folded composer toolbar puts what left it in, in the toolbar's
 * order, so its first row is the last control to leave: the tool row's
 * controls and the host's among them, then schedule; then the conversation's
 * settings (model, workspace); then the tools placed beside Send.
 *
 * Its items stay mounted while it is closed, so a row's state (schedule's
 * reads, a plugin row's subscription) lasts across openings. Controls drawn
 * inside it read `ComposerMenuContext` for the button a follow-up popup opens
 * from and for `hold`, which keeps the fold while that popup is open. With no
 * rows its button leaves the toolbar, since plugin rows decide for
 * themselves whether they show.
 */
export function ComposerToolMenu({
  tools,
  settings,
  sendRows,
  returnFocus,
  hold,
  rowsRef,
}: {
  /** The tool row's rows, given the control a picker opens from. */
  tools?: ((anchor: Element | null) => ReactNode) | undefined;
  /** The conversation's own controls, drawn as rows, in a section. */
  settings?: ReactNode;
  /** Plugin rows from the tools placed beside Send, after a divider. */
  sendRows?: ReactNode;
  /** Set to the menu's button, for a mode opened from it to return focus to. */
  returnFocus?: Ref<HTMLButtonElement> | undefined;
  /** Keeps the toolbar's fold until the returned release is called. */
  hold(): () => void;
  /** Given the element that holds the rows, for the fold to read. */
  rowsRef?: ((element: HTMLDivElement | null) => void) | undefined;
}) {
  const popup = useRef<HTMLDivElement>(null);
  const popupRef = useCallback(
    (element: HTMLDivElement | null) => {
      popup.current = element;
      rowsRef?.(element);
    },
    [rowsRef],
  );
  const [rows, setRows] = useState(true);
  useLayoutEffect(() => {
    const element = popup.current;
    if (!element) return;
    const read = () => setRows(!!element.querySelector('[role^="menuitem"]'));
    read();
    const observer = new MutationObserver(read);
    observer.observe(element, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, []);
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
  const ref = useCallback(
    (element: HTMLButtonElement | null) => {
      setTrigger(element);
      if (typeof returnFocus === "function") returnFocus(element);
      else if (returnFocus) returnFocus.current = element;
    },
    [returnFocus],
  );
  const host = useMemo<ComposerMenuHost>(
    () => ({ anchor: () => trigger, hold }),
    [trigger, hold],
  );
  return (
    <MenuRoot>
      <MenuTrigger
        render={
          <IconButton
            ref={ref}
            size="sm"
            type="button"
            aria-label="More tools"
            title="More tools"
            hidden={!rows}
            data-tool-menu=""
            icon={<DotsThreeIcon size={16} />}
          />
        }
      />
      <MenuPopup ref={popupRef} side="top" align="start" keepMounted>
        <ComposerMenuContext value={host}>
          <MenuSection>{tools?.(trigger)}</MenuSection>
          <MenuSection>{settings}</MenuSection>
          <MenuSection>{sendRows}</MenuSection>
        </ComposerMenuContext>
      </MenuPopup>
    </MenuRoot>
  );
}
