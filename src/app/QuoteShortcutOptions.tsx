import { useState } from "react";
import { SwitchPreferenceRow } from "../shared/design-system/ui/SwitchPreferenceRow";
import { quoteLinkPreference } from "../features/messages/quote-link-preference";
import styles from "./QuoteShortcutOptions.module.css";

/** The Quote shortcut's own choice, shown under its row: whether a quote
 * starts with a link to the message it came from, with a sample. */
export function QuoteShortcutOptions() {
  const checked = quoteLinkPreference.usePreference();
  const [error, setError] = useState<string | null>(null);
  return (
    <SwitchPreferenceRow
      label="Include link to the message"
      description="Adds a “From” line that opens the quoted message."
      checked={checked}
      onCheckedChange={(enabled) => setError(quoteLinkPreference.set(enabled))}
      feedback={
        <div className="grid gap-2 text-body-sm">
          <figure className={styles.example} aria-label="Quote example">
            <figcaption className={styles.caption}>Example</figcaption>
            {checked && (
              <p className="m-0">
                From <span className={styles.link}>Sam in #design</span>:
              </p>
            )}
            <blockquote className={styles.quote}>
              Let’s ship the new header on Friday.
            </blockquote>
          </figure>
          {error && (
            <p role="alert" className="m-0 text-standard">
              {error}
            </p>
          )}
        </div>
      }
    />
  );
}
