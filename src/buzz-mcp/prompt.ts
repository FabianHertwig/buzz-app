// What the Buzz tools tell an agent outside their own descriptions: the
// product help line, and the turn instructions the tools' routing depends
// on. How to post is in the base prompt's sections
// (features/agent-harness/sections).
import productHelp from "../features/agent-harness/sections/product-help.md?raw";

/** The base prompt's Product help section, which a client that connects
 * without the base prompt gets as the server's instructions. */
export const BUZZ_HELP_PROMPT = productHelp.trim();

/** Which tool starts a Solo chat, for the server instructions: the
 * solo_worker tools' "Solo chat" wording otherwise draws agents asked to
 * start one. */
export const SOLO_CHAT_HINT =
  "start a Solo chat with channel_create solo; solo_worker tools act only on workers an owner authorized you to run";

/** The turn instruction for a conversation whose messages stay at the
 * channel's top level; the tools refuse a reply into a thread there. */
export const TOP_LEVEL_PROMPT =
  "This is a continuous personal chat in the current channel. Continue this channel's conversation. Post progress, results and failures at the channel top level: use the current channel and omit `reply`; do not start or continue a thread here. Destinations you are explicitly asked to use elsewhere keep their own routing.";

/** The note on a turn given again after closing or reloading the app stopped
 * it partway, or it failed because its harness was signed out. */
export const RESUMED_PROMPT =
  "Note: Your turn on this message stopped before it finished, because the app closed or reloaded, your harness was signed out or the connection was lost. Carry on where you left off: check what this session and the conversation show you already did, and do not redo finished work or repeat messages you already sent.";

/** A mention answered at the top level of a channel that is not a Solo
 * chat, as a plugin placed it: the owner's request, routed like the thread
 * text, with the top level as its default. */
export const TOP_LEVEL_MENTION_PROMPT =
  "`send` posts at the channel top level by default: use the current channel and omit `reply`, so the conversation stays at the top level. If the human explicitly asks for a thread or a reply under a message, pass `reply`. If the requested destination is ambiguous, ask before sending.";

/** A subscription names a channel conversation, with reporting policy in its Interest. */
export const CHANNEL_LEVEL_PROMPT =
  "This wake is delivered at channel level. Post here without reply unless the Interest instructions direct a different channel or thread. The delivery address selects this execution conversation and the default posting destination; explicit reporting instructions in the Interest take precedence. The address grants no additional permission.";
