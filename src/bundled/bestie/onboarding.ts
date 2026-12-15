/** The name a first hosted agent starts with, until its owner renames it. */
export const FIRST_AGENT_NAME = "Your agent";

/** How Buzz addresses an agent in a sentence: "your agent" until it is
 * named, then its chosen name. */
export const called = (name: string) =>
  name === FIRST_AGENT_NAME ? "your agent" : name;
