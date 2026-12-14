import { useId, useRef, useState } from "react";
import { Button } from "../../shared/design-system/ui/Button";
import { Dialog, type DialogProps } from "../../shared/design-system/ui/Dialog";
import { Field } from "../../shared/design-system/ui/Field";
import { Input } from "../../shared/design-system/ui/Input";

/** The relay's limit for a channel name. */
const longest = 120;

/**
 * Names a new chat that no agent will name: the step after choosing a
 * separate chat over an existing DM. The name starts as the first message's
 * title and is selected, so typing replaces it and Enter accepts it.
 */
export function NameChatDialog({
  initialName,
  pending,
  error,
  finalFocus,
  onCreate,
  onClose,
}: {
  initialName: string;
  pending: boolean;
  /** Why the last try to start the chat failed: the reason, or `true` when
   * there is none to show. */
  error: string | boolean;
  finalFocus?: DialogProps["finalFocus"];
  onCreate(name: string): void;
  /** Back to the draft with nothing sent. */
  onClose(): void;
}) {
  const formId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(initialName.slice(0, longest));
  const trimmed = name.trim();
  return (
    <Dialog
      size="compact"
      open
      dismissOnOutsideClick={false}
      preventClose={pending}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="Name this chat"
      initialFocus={input}
      finalFocus={finalFocus}
      actions={
        <>
          <Button disabled={pending} focusableWhenDisabled onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="prominent"
            type="submit"
            form={formId}
            loading={pending}
            disabled={!trimmed}
          >
            Start chat
          </Button>
        </>
      }
    >
      <form
        id={formId}
        onSubmit={(event) => {
          event.preventDefault();
          event.stopPropagation();
          if (!pending && trimmed) onCreate(trimmed);
        }}
      >
        <Field
          label="Chat name"
          labelVisibility="hidden"
          error={
            typeof error === "string" && error.trim()
              ? error
              : error
                ? "The chat didn't start. Try again."
                : undefined
          }
        >
          <Input
            ref={input}
            value={name}
            onValueChange={setName}
            onFocus={(event) => event.currentTarget.select()}
            maxLength={longest}
            readOnly={pending}
            autoComplete="off"
          />
        </Field>
      </form>
    </Dialog>
  );
}
