import { useState, type ReactNode, type Ref } from "react";
import { AvatarStack } from "../../shared/design-system/ui/AvatarStack";
import { Button } from "../../shared/design-system/ui/Button";
import { XIcon } from "../../shared/design-system/icons/index";
import styles from "./NewMessage.module.css";

/** A person or agent picked on To, as the composer pill's button: a click
 * removes them. Pointing at it or focusing it by keyboard swaps the face for
 * an x. */
export function RecipientChip({
  name,
  picture,
  agent,
  label,
  detail,
  disabled,
  buttonRef,
  onPointerDown,
  onClick,
}: {
  name: string;
  picture: string | undefined;
  agent: boolean | undefined;
  label: string;
  /** Shown after the name, such as a discriminator for a shared name. */
  detail?: ReactNode;
  disabled?: boolean | undefined;
  buttonRef?: Ref<HTMLButtonElement>;
  onPointerDown?: (event: React.PointerEvent<HTMLButtonElement>) => void;
  onClick: (event: React.MouseEvent<HTMLButtonElement>) => void;
}) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const swapped = !disabled && (hovered || focused);
  return (
    <Button
      ref={buttonRef}
      size="sm"
      variant="subtle"
      aria-label={label}
      disabled={disabled}
      onPointerDown={onPointerDown}
      onPointerEnter={(event) => {
        if (event.pointerType === "mouse") setHovered(true);
      }}
      onPointerLeave={() => setHovered(false)}
      onFocus={(event) =>
        setFocused(event.currentTarget.matches(":focus-visible"))
      }
      onBlur={() => setFocused(false)}
      onClick={onClick}
    >
      <AvatarStack
        size="small"
        items={[
          {
            id: name,
            name,
            src: swapped ? undefined : picture,
            ...(swapped && {
              fallbackContent: <XIcon size={12} aria-hidden="true" />,
            }),
            shape: agent ? "squircle" : "circle",
          },
        ]}
      />
      <span className={styles.recipientName}>{name}</span>
      {detail}
    </Button>
  );
}
