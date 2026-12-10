import type { ChannelSummary } from "../../features/relay/contracts";

export type SuggestedChannel = Pick<
  ChannelSummary,
  "id" | "name" | "description" | "channelType" | "archived"
>;

const FILLER = new Set(
  (
    "about after again also and are but can for from get have help how into just like make more " +
    "need out our over some that the their them then there these they this those use want was what " +
    "when where which who will with would you your"
  ).split(" "),
);

const words = (text: string) =>
  text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [];

/** The same word, or one that begins the other from four letters up, so a
 * goal's "plan" finds "planning" and "trip" finds "trips". */
const alike = (a: string, b: string) =>
  a === b ||
  (Math.min(a.length, b.length) >= 4 && (a.startsWith(b) || b.startsWith(a)));

/** Public channels whose name or description share words with the owner's
 * saved goal, best matches first. It only ranks what the read-only directory
 * already names: nothing here looks channels up or joins them. */
export function suggestChannels(
  goal: string | undefined,
  directory: readonly SuggestedChannel[],
  exclude: ReadonlySet<string>,
  limit = 3,
): readonly SuggestedChannel[] {
  const wanted = new Set(words(goal ?? "").filter((word) => !FILLER.has(word)));
  if (!wanted.size) return [];
  return directory
    .filter(
      (channel) =>
        !channel.archived &&
        !exclude.has(channel.id) &&
        (!channel.channelType ||
          channel.channelType === "stream" ||
          channel.channelType === "forum"),
    )
    .map((channel) => {
      const named = words(channel.name);
      const described = words(channel.description ?? "");
      let score = 0;
      for (const word of wanted)
        score +=
          (named.some((item) => alike(item, word)) ? 2 : 0) +
          (described.some((item) => alike(item, word)) ? 1 : 0);
      return { channel, score };
    })
    .filter(({ score }) => score > 0)
    .sort(
      (a, b) =>
        b.score - a.score || a.channel.name.localeCompare(b.channel.name),
    )
    .slice(0, limit)
    .map(({ channel }) => channel);
}
