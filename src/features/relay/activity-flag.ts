/**
 * Whether this build takes unread from the relay's `/buzz/v1` activity list.
 * Off unless the build sets `VITE_BUZZ_RELAY_V1_UNREAD=1`: the phone still
 * writes its reads only to NIP-RS, so a desktop that stopped reading NIP-RS
 * would stop seeing them. Off, the NIP-RS path runs as it did before: no
 * `/buzz/v1` request, no carryover, no mute move.
 *
 * A function, not a constant, so a test can set the variable per case.
 */
export const activityV1Enabled = () =>
  import.meta.env.VITE_BUZZ_RELAY_V1_UNREAD === "1";
