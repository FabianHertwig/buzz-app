import { type ReactNode, useState } from "react";
import {
  FutureTimePicker,
  FutureTimeSummary,
  useFutureTime,
} from "../../features/messages/FutureTime";
import { Button } from "../../shared/design-system/ui/Button";
import { Field } from "../../shared/design-system/ui/Field";
import { Textarea } from "../../shared/design-system/ui/Textarea";
import { NOTE_MAX_LENGTH, PRESETS } from "./model";
import styles from "./Reminders.module.css";

/** What the editor saves: a due time and a note. */
export type ItemChange = Readonly<{
  notBefore: number;
  note: string;
}>;

/** A form that saves a saved item's fields, with Cancel and Save. */
function EditorForm({
  valid,
  save,
  close,
  children,
}: {
  valid: boolean;
  /** Closes on success; a thrown error stays in the form. */
  save(): Promise<unknown>;
  close(): void;
  /** The fields, disabled while `pending`; `changed` clears a shown error. */
  children(state: { pending: boolean; changed(): void }): ReactNode;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const submit = async () => {
    if (!valid || pending) return;
    setPending(true);
    setError(undefined);
    try {
      await save();
      close();
    } catch {
      setError("The item could not be saved. Try again.");
      setPending(false);
    }
  };
  return (
    <form
      className={styles.editor}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
      // Enter adds a line to a note, so ⌘Enter saves from any field.
      onKeyDown={(event) => {
        if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
          event.preventDefault();
          void submit();
        }
      }}
    >
      {children({ pending, changed: () => setError(undefined) })}
      {error && (
        <p role="alert" className="text-body-sm text-danger">
          {error}
        </p>
      )}
      <div className={styles.editorActions}>
        <Button size="sm" disabled={pending} onClick={close}>
          Cancel
        </Button>
        <Button
          type="submit"
          size="sm"
          variant="prominent"
          loading={pending}
          disabled={pending || !valid}
        >
          Save
        </Button>
      </div>
    </form>
  );
}

function NoteField({
  value,
  optional,
  disabled,
  onChange,
}: {
  value: string;
  optional: boolean;
  disabled: boolean;
  onChange(value: string): void;
}) {
  return (
    <Field label="Note" optional={optional}>
      <Textarea
        value={value}
        maxLength={NOTE_MAX_LENGTH}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        // Focus from a popover or Tab lands after the text, so typing adds
        // to the note; a click still puts the caret where it lands.
        onFocus={(event) => {
          const end = event.currentTarget.value.length;
          event.currentTarget.setSelectionRange(end, end);
        }}
      />
    </Field>
  );
}

/** When to be reminded of a saved item, and its note.
 * Opens with the item's own values; a due time that has passed stays as it is
 * until it is changed, so editing the note never moves it. */
export function ItemEditor({
  notBefore,
  note: initialNote = "",
  save,
  close,
}: {
  notBefore?: number | undefined;
  note?: string | undefined;
  /** Closes on success; a thrown error stays in the editor. */
  save(change: ItemChange): Promise<unknown>;
  close(): void;
}) {
  // Without a due time yet, it starts where the Tomorrow at 9am preset would.
  const time = useFutureTime({
    initial: notBefore ?? PRESETS.tomorrow.at(),
    keepInitial: true,
  });
  const [note, setNote] = useState(initialNote);
  return (
    <EditorForm
      valid={time.valid}
      save={() => save({ notBefore: time.at, note })}
      close={close}
    >
      {({ pending, changed }) => (
        <>
          <NoteField
            value={note}
            optional
            disabled={pending}
            onChange={(next) => {
              setNote(next);
              changed();
            }}
          />
          <Field label="Remind me" nativeLabel={false}>
            <FutureTimePicker
              time={time}
              label="Remind me"
              layout="compact"
              disabled={pending}
              onChange={changed}
            />
          </Field>
          {/* Last, just above Save, so it reads as what Save sets. */}
          <FutureTimeSummary time={time} verb="Due" />
        </>
      )}
    </EditorForm>
  );
}

/** A saved item's note on its own, saved without touching its due time. An
 * item without a message needs its note, since that's all it has. */
export function NoteEditor({
  note: initialNote = "",
  required,
  save,
  close,
}: {
  note?: string | undefined;
  required: boolean;
  /** Closes on success; a thrown error stays in the editor. */
  save(note: string): Promise<unknown>;
  close(): void;
}) {
  const [note, setNote] = useState(initialNote);
  return (
    <EditorForm
      valid={!required || note.trim() !== ""}
      save={() => save(note)}
      close={close}
    >
      {({ pending, changed }) => (
        <NoteField
          value={note}
          optional={!required}
          disabled={pending}
          onChange={(next) => {
            setNote(next);
            changed();
          }}
        />
      )}
    </EditorForm>
  );
}
