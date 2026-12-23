import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentType,
} from "react";
import type {
  ComposerMenuRowProps,
  ComposerToolProps,
} from "../../features/conversation/contracts";
import { SmileyIcon } from "../../shared/design-system/icons";
import type { AddEmoji } from "./add-emoji";
import { communityFromScope } from "../../features/relay/gifs";
import { EmojiPicker } from "./EmojiPicker";
import type { GifShortcut } from "./gif-shortcut";

/** The emoji picker as a row of a folded composer's menu: choosing it, or the
 * GIF shortcut, opens the picker from the menu's button, keeping the
 * toolbar's fold until the picker closes. */
export function EmojiMenuRow({
  Row,
  anchor,
  hold,
  session,
  scope,
  disabled,
  insertText,
  focus,
  gifShortcut,
  addEmoji,
}: Pick<
  ComposerToolProps,
  "session" | "scope" | "disabled" | "insertText" | "focus"
> & {
  Row: ComponentType<ComposerMenuRowProps>;
  anchor(): HTMLElement | null;
  hold(): () => void;
  gifShortcut: GifShortcut;
  addEmoji: AddEmoji;
}) {
  const id = useId();
  const origin = useRef<HTMLElement | null>(null);
  const picked = useRef(false);
  const [open, setOpen] = useState<"emoji" | "gifs">();
  // Turned off while open, the picker closes for good, releasing the fold.
  if (open && disabled) setOpen(undefined);
  // An effect, so a page hidden and shown again takes the hold back, and a
  // layout one, so nothing unfolds before it is taken.
  const holding = !!open;
  useLayoutEffect(() => {
    if (holding) return hold();
  }, [hold, holding]);
  const show = (tab: "emoji" | "gifs") => {
    origin.current = anchor();
    picked.current = false;
    void session.emoji.ensure("foreground");
    setOpen(tab);
  };
  const showLatest = useRef(show);
  showLatest.current = show;
  // While folded into the menu, the GIF shortcut still opens the picker. An
  // open picker keeps the shortcut itself, so this one steps aside meanwhile.
  const community = communityFromScope(scope);
  useEffect(() => {
    const form = anchor()?.closest("form");
    if (!form || disabled || !community || open) return;
    return gifShortcut.register(form, () => showLatest.current("gifs"));
  }, [anchor, disabled, community, open, gifShortcut]);
  return (
    <>
      <Row
        label="Emoji and GIFs"
        icon={<SmileyIcon size={16} />}
        disabled={disabled}
        onSelect={() => show("emoji")}
      />
      {open && (
        <EmojiPicker
          gifShortcut={gifShortcut}
          addEmoji={addEmoji}
          session={session}
          scope={scope}
          disabled={disabled}
          startOn={open}
          insert={(value) => {
            const inserted = insertText(value);
            if (inserted !== false) picked.current = true;
            return inserted;
          }}
          externalTrigger={{
            ref: origin,
            id,
            close: () => setOpen(undefined),
            // After a pick, back to the draft; otherwise to the menu's button.
            finalFocus: () => {
              if (picked.current) {
                focus();
                return false;
              }
              return origin.current?.isConnected ? origin.current : false;
            },
          }}
        />
      )}
    </>
  );
}
