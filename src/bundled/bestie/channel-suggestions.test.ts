import { expect, it } from "vitest";
import { suggestChannels, type SuggestedChannel } from "./channel-suggestions";

const channel = (
  id: string,
  name: string,
  description?: string,
  extra: Partial<SuggestedChannel> = {},
): SuggestedChannel => ({
  id,
  name,
  description,
  channelType: "stream",
  ...extra,
});

const directory = [
  channel("1", "travel-planning", "Trips and itineraries"),
  channel("2", "general", "Company news and a trip report now and then"),
  channel("3", "cooking", "Recipes"),
  channel("4", "trips-archive", "Old trips", { archived: true }),
  channel("5", "design", "Design reviews", { channelType: "solo" }),
  channel("6", "trip", undefined),
];

it("ranks open channels by the words they share with the goal, name matches first", () => {
  expect(
    suggestChannels("I want to plan a trip", directory, new Set()).map(
      (item) => item.id,
    ),
  ).toEqual(["1", "6", "2"]);
  expect(
    suggestChannels("cook dinner recipes", directory, new Set()).map(
      (item) => item.id,
    ),
  ).toEqual(["3"]);
});

it("skips joined, archived and non-channel entries, filler words and an empty goal", () => {
  expect(
    suggestChannels("trip", directory, new Set(["6", "1"])).map(
      (item) => item.id,
    ),
  ).toEqual(["2"]);
  expect(suggestChannels("design reviews", directory, new Set())).toEqual([]);
  expect(suggestChannels("the and you", directory, new Set())).toEqual([]);
  expect(suggestChannels(undefined, directory, new Set())).toEqual([]);
  expect(suggestChannels("", directory, new Set())).toEqual([]);
});

it("keeps at most the limit", () => {
  const many = Array.from({ length: 6 }, (_, index) =>
    channel(String(index), `trip-${index}`),
  );
  expect(suggestChannels("trip", many, new Set())).toHaveLength(3);
});

it("only ever returns channels from the directory, whatever the goal says", () => {
  const found = suggestChannels(
    "kayaking patagonia trip",
    directory,
    new Set(),
  );
  expect(found.every((item) => directory.includes(item))).toBe(true);
  expect(found.map((item) => item.name)).not.toContain("kayaking");
  expect(suggestChannels("kayaking patagonia", directory, new Set())).toEqual(
    [],
  );
});
