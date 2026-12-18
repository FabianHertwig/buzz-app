/** A source token's canonical form; its meaning lives only in the host. */
export const MANAGED_SOURCE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** One managed source a send shares, beside the receipt of the upload that
 * carried the bytes the app read for it. */
export type SharedManagedSource = Readonly<{
  managedSource: string;
  url: string;
  sha256: string;
  size: number;
}>;

/** The app's own notes on a message template, kept out of its signed event
 * and out of every public publish option. */
const shared = new WeakMap<object, readonly SharedManagedSource[]>();

/** Notes that `template` shares `sources`, so native confirmation of the
 * message completes their pickup. */
export function shareManagedSources(
  template: object,
  sources: readonly SharedManagedSource[],
) {
  if (sources.length) shared.set(template, Object.freeze([...sources]));
}

/** The sources `template` shares, as {@link shareManagedSources} noted them. */
export const sharedManagedSources = (template: object) => shared.get(template);
