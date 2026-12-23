import type { ReactNode, Ref } from "react";

/** The one receipt for a change the channel's membership authority (NIP-MA)
 * has yet to decide: the relay stored it, so nothing has changed. It is seen
 * and announced, and every view that reports such an outcome uses it, so the
 * join notices and the members dialog say it the same way.
 *
 * Render it with the control that asks for the change, even with no `children`:
 * the live region has to be in the page, empty, before the text arrives, or an
 * announcement can go to a region nothing is listening to yet (see "Copy
 * feedback" in DESIGN.md). While empty it takes no room.
 *
 * `receiptRef` is the text, not the live region, so a view can move focus there
 * when the control that asked for the change is replaced by this receipt. */
export function RequestedReceipt({
  children,
  className = "",
  receiptRef,
}: {
  children?: ReactNode;
  className?: string;
  receiptRef?: Ref<HTMLParagraphElement>;
}) {
  return (
    <div role="status" className={`empty:absolute ${className}`.trim()}>
      {children ? (
        <p
          ref={receiptRef}
          tabIndex={-1}
          className="m-0 text-body-sm text-subtle"
        >
          {children}
        </p>
      ) : null}
    </div>
  );
}
