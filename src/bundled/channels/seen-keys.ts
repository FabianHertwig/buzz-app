// The sidebar's Seen keys, with no imports, so browser journeys can mark them
// seen without spelling them out.

/** The sidebar tour's key with the tours service, which Seen sets once it's
 * answered or closed. A later release uses a new key so it shows once more. */
export const sidebarTourKey = "buzz.channels/sidebar-tour-workspaces-1";
/** Set when someone who used the earlier sidebar answers the tour, so their
 * other communities keep showing everything, as that sidebar did. */
export const fromEarlierSidebarKey = "buzz.channels/sidebar-from-earlier";
/** Set once someone resizes a card, retiring the grip's tip. */
export const gripTipKey = "buzz.channels/sidebar-grip-tip";
