/** Whether this platform's desktop host can resolve managed sources. Native
 * reading opens a source anchored to its creation only on Unix, so Windows
 * has none. */
export const managedSourcePlatform = () =>
  typeof navigator !== "undefined" && !/^win/i.test(navigator.platform);

/** A source token's canonical form; its meaning lives only in the host. */
export const MANAGED_SOURCE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
