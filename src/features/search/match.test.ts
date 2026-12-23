import { describe, expect, it } from "vitest";
import { MatchRank, matchName } from "./match";

/** The label with its matched code points in brackets. */
const marked = (label: string, needle: string) => {
  const found = matchName(label, needle);
  if (!found) return undefined;
  const at = new Set(found.positions);
  return [...label]
    .map((char, index) => (at.has(index) ? `[${char}]` : char))
    .join("")
    .replaceAll("][", "");
};

describe("matchName", () => {
  it.each([
    ["buzz-team", "buzz-team", MatchRank.exact, "[buzz-team]"],
    ["buzz-team-notes", "buzz-team", MatchRank.prefix, "[buzz-team]-notes"],
    ["old buzz-team", "buzz-team", MatchRank.wordStart, "old [buzz-team]"],
    ["mybuzz-team", "buzz-team", MatchRank.substring, "my[buzz-team]"],
    ["buzz-hive-team", "buzz-team", MatchRank.wordRuns, "[buzz-]hive-[team]"],
    [
      "team-launch-planning",
      "tlp",
      MatchRank.wordRuns,
      "[t]eam-[l]aunch-[p]lanning",
    ],
    [
      "buzz-community",
      "buzz community",
      MatchRank.wordRuns,
      "[buzz]-[community]",
    ],
    [
      "Latest aspen ab results",
      "lat res",
      MatchRank.wordRuns,
      "[Lat]est aspen ab [res]ults",
    ],
    ["ios17-release", "ios 17", MatchRank.wordRuns, "[ios17]-release"],
    [
      "team-launch-planning",
      "team lp",
      MatchRank.wordRuns,
      "[team]-[l]aunch-[p]lanning",
    ],
    ["new york city", "ny city", MatchRank.wordRuns, "[n]ew [y]ork [city]"],
    [
      "team-launch-planning-notes",
      "lp notes",
      MatchRank.wordRuns,
      "team-[l]aunch-[p]lanning-[notes]",
    ],
    [
      "on-call-handoff",
      "oncall handoff",
      MatchRank.wordRuns,
      "[on]-[call]-[handoff]",
    ],
    ["buzz-hive-team", "team buzz", MatchRank.words, "[buzz]-hive-[team]"],
    [
      "React docs for ReactNative",
      "react-native",
      MatchRank.words,
      "React docs for [ReactNative]",
    ],
    ["q-and-a", "a q", MatchRank.words, "[q]-and-[a]"],
    ["काम-की", "की काम", MatchRank.words, "[काम]-[की]"],
    ["buzz-app", "bzapp", MatchRank.inOrder, "[b]u[z]z-[app]"],
    ["general", "gnrl", MatchRank.inOrder, "[g]e[n]e[r]a[l]"],
    ["agent-teams", "agnttms", MatchRank.inOrder, "[ag]e[nt]-[t]ea[ms]"],
    ["big-grape", "bgp", MatchRank.inOrder, "[b]ig-[g]ra[p]e"],
    ["team-😀-x", "tmx", MatchRank.inOrder, "[t]ea[m]-😀-[x]"],
  ])("%s for %s", (label, needle, rank, underlined) => {
    expect(matchName(label, needle)?.rank).toBe(rank);
    expect(marked(label, needle)).toBe(underlined);
  });

  it.each([
    ["Buzz-alerts monitor false alarm tuning", "buzz-team"],
    ["https://github.com/example-org/buzz-app/pulls", "buzz-team"],
    ["Add a local task log and Attention source", "lat ts"],
    ["pick the latest message with the shared ordering", "lat ts"],
    ["Latest aspen ab results", "lat ts"],
    ["buzz-internal-investments", "buzz-team"],
    ["buzz-internal-investments", "buzzteam"],
    ["debug-pr", "bgp"],
    ["lobster-cat", "bc"],
    ["buzz-app", "bzz app"],
    ["general", "-"],
    ["quality", "q&a"],
    ["काम", "की"],
    ["बाकी-काम", "की काम"],
    ["काम-कल", "मक"],
    ["buzz-app", "ppazb"],
    ["design-system", "dsgnx"],
    ["abc-cafe\u0301s", "e\u0301 abc"],
  ])("%s does not match %s", (label, needle) => {
    expect(matchName(label, needle)).toBeUndefined();
  });
});
