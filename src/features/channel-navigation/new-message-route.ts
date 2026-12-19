import type {
  JsonValue,
  NavigationScope,
  OpenTarget,
} from "../navigation/targets";

// Kept apart from the rest of the Channels routes so links can address a
// draft without importing every Channels route and its dependencies.

const personKey = /^[0-9a-f]{64}$/;
const workspaceId = (value: unknown): value is string =>
  typeof value === "string" && !!value.trim() && value.length <= 256;

/** Choosing to message people: who, and when it was chosen. */
export type MessageIntent = Readonly<{ to: readonly string[]; at: number }>;

// One person, as links and profiles address them, or a new message's draft
// to several, as Drafts & sent continues it.
function recipients(to: JsonValue | undefined) {
  const list = typeof to === "string" ? [to] : Array.isArray(to) ? to : [];
  return list.length > 0 &&
    list.length <= 8 &&
    new Set(list).size === list.length &&
    list.every((key) => typeof key === "string" && personKey.test(key))
    ? (list as readonly string[])
    : undefined;
}

/** A new direct message, addressed to one person when opened from them, or
 * to several when continuing a draft. A choice of nobody starts a new one.
 * Nothing exists on the relay until its first send. */
export function newMessage(params: JsonValue | undefined):
  | {
      intent?: MessageIntent;
      workspace?: string;
      starred?: true;
      agentChat?: true;
    }
  | undefined {
  if (params === "new-message") return {};
  if (!params || typeof params !== "object" || Array.isArray(params)) return;
  const { kind, to, at, workspace, starred, agentChat, ...rest } = params as {
    readonly [key: string]: JsonValue;
  };
  if (
    kind !== "new-message" ||
    Object.keys(rest).length ||
    (agentChat !== undefined && agentChat !== true)
  )
    return;
  const chosenAt = typeof at === "number" && Number.isSafeInteger(at) && at > 0;
  // A workspace's or Favorites' New DM is a new message there; earlier
  // builds' routes named only the place.
  const place =
    workspaceId(workspace) && starred === undefined
      ? { workspace }
      : starred === true && workspace === undefined
        ? { starred }
        : undefined;
  if (place && to === undefined) {
    if (at === undefined) return place;
    if (chosenAt) return { ...place, intent: { to: [], at } };
    return;
  }
  const people = to === undefined ? [] : recipients(to);
  if (workspace === undefined && starred === undefined && people && chosenAt)
    return {
      intent: { to: people, at },
      ...(agentChat && people.length ? { agentChat } : {}),
    };
}

const intentOrder = "buzz-message-intent.v1";
let issued = 0;
/** The order of a new choice: after every earlier one, in every window,
 * even when the clock moves back. */
export function nextMessageIntent() {
  let last = issued;
  try {
    last = Math.max(last, Number(localStorage.getItem(intentOrder)) || 0);
  } catch {
    /* Without storage, this window still orders its own choices. */
  }
  issued = Math.max(Date.now(), last + 1);
  try {
    localStorage.setItem(intentOrder, String(issued));
  } catch {
    /* As above. */
  }
  return issued;
}

/** A New message draft addressed to `to`, one person or several, or a new
 * message to nobody yet. Each choice is its own visit,
 * ordered after every earlier one, so choosing the same person again
 * addresses it anew. */
export function newMessageTarget(
  scope: NavigationScope,
  to: string | readonly string[],
  at = nextMessageIntent(),
  /** An Agents row with no DM yet: the new chat view, its To fixed. */
  agentChat?: true,
): OpenTarget {
  // One person stays a key, as links address them.
  const people = typeof to === "string" ? [to] : to;
  return {
    version: 1,
    kind: "page",
    pluginId: "buzz.channels",
    pageId: "channels",
    scope,
    route: {
      version: 1,
      params: people.length
        ? {
            kind: "new-message",
            to: people.length === 1 ? (people[0] as string) : [...people],
            at,
            ...(agentChat ? { agentChat } : {}),
          }
        : { kind: "new-message", at },
    },
  };
}

/** A new message in `workspace`, so an addressed draft waits as from any
 * other New DM. */
export const workspaceMessageTarget = (
  scope: NavigationScope,
  workspace: string,
  at = nextMessageIntent(),
): OpenTarget => ({
  version: 1,
  kind: "page",
  pluginId: "buzz.channels",
  pageId: "channels",
  scope,
  route: { version: 1, params: { kind: "new-message", workspace, at } },
});

/** A new message whose conversation lands in Favorites, so an addressed
 * draft waits as from any other New DM. */
export const starredMessageTarget = (
  scope: NavigationScope,
  at = nextMessageIntent(),
): OpenTarget => ({
  version: 1,
  kind: "page",
  pluginId: "buzz.channels",
  pageId: "channels",
  scope,
  route: { version: 1, params: { kind: "new-message", starred: true, at } },
});
