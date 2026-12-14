import type { BuzzClient, Context } from "./client";

/** Whether a message in `channel`, in the thread `root` or at the top level
 * when undefined, is in the calling session's own conversation: its channel
 * when the session is the whole channel, otherwise its thread. Unsure is no. */
export function ownConversation(
  client: Pick<BuzzClient, "threadsApart">,
  context: Context,
  channel: string,
  root: string | undefined,
) {
  if (channel !== context.channel) return false;
  if (context.wholeChannel) return true;
  if (context.root) return root === context.root;
  // With no thread, the session is the channel, apart from threads that
  // the host says have, or may have, sessions of their own.
  return (
    root === undefined ||
    !client.threadsApart ||
    client.threadsApart(channel) === false
  );
}
