import { useCallback, useEffect, useState } from "react";
import { plainText } from "../markdown/plain-text";

/** How long a notice stays in the region: long enough to be read, short
 * enough that a later edit or deletion never leaves it behind. */
const NOTICE_MS = 5_000;

/**
 * Reads a revealed message out when another control took focus for its
 * opening, as focusing the row itself would have: its author, then its text
 * as an alert shows it, with spoilers redacted. `content` gives a message's
 * source by ID. The region stays mounted so assistive technology observes
 * each change.
 */
export function useArrivalAnnouncement(
  content: (messageId: string) => string | undefined,
) {
  const [notice, setNotice] = useState({ text: "", sequence: 0 });
  const announce = useCallback(
    (row: HTMLElement) => {
      const message = row.closest<HTMLElement>("[data-message-id]");
      const id = message?.dataset.messageId;
      const source = id === undefined ? undefined : content(id);
      if (source === undefined) return;
      const author = message
        ?.querySelector("[data-row-author]")
        ?.textContent?.trim();
      const body = plainText(source);
      const text = [author, body].filter(Boolean).join(": ");
      if (text)
        setNotice((previous) => ({ text, sequence: previous.sequence + 1 }));
    },
    [content],
  );
  useEffect(() => {
    if (!notice.text) return;
    const timer = setTimeout(
      () => setNotice((previous) => ({ ...previous, text: "" })),
      NOTICE_MS,
    );
    return () => clearTimeout(timer);
  }, [notice]);
  const region = (
    <span className="sr-only" role="status">
      {notice.text && <span key={notice.sequence}>{notice.text}</span>}
    </span>
  );
  return [announce, region] as const;
}
