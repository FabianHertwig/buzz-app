/** How long a saved head may be restored. A week covers a weekend or a short
 * absence; an older head is cheaper to read again than to trust. Its own
 * module, so tests that replace the disk store keep the real limit. */
export const HEAD_MAX_AGE = 7 * 24 * 60 * 60 * 1000;
/** How old a saved head may be when only the saved roster authorizes it. The
 * saved roster is itself a day old at most; an older head waits until the
 * relay confirms its channel. */
export const UNCONFIRMED_HEAD_MAX_AGE = 24 * 60 * 60 * 1000;
