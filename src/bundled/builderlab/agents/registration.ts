import { pendingAdoption } from "../../../features/agents/adopt-existing-agent";

const PREFIX = "buzz.builderlab.registration.v1:";
// Beekeeper guarantees registration replay for seven days. Leave a margin.
const RETRY_WINDOW = 7 * 24 * 60 * 60 * 1000 - 5 * 60 * 1000;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** A replay sends the picture it was first sent with; Beekeeper refuses a
 * different one. `createdAt` is absent from intents saved by older builds. */
export type RegistrationIntent = Readonly<{
  storageKey: string;
  key: string;
  picture?: string;
  createdAt?: number;
}>;

const scopeKey = (target: string, subject: string, name: string) =>
  JSON.stringify([target, subject, name]);

function savedIntent(storageKey: string): RegistrationIntent | undefined {
  let saved: { key: string; createdAt: number; picture?: unknown } | null;
  try {
    saved = JSON.parse(localStorage.getItem(storageKey) ?? "null");
  } catch {
    throw new Error(
      "Could not read the pending creation. No new agent was registered.",
    );
  }
  if (!saved) return undefined;
  const now = Date.now();
  if (
    typeof saved.key !== "string" ||
    !UUID.test(saved.key) ||
    !Number.isFinite(saved.createdAt) ||
    saved.createdAt > now ||
    now - saved.createdAt >= RETRY_WINDOW ||
    (saved.picture !== undefined && typeof saved.picture !== "string")
  )
    throw new Error(
      "This pending creation cannot be retried safely. Check the agent list before creating with a different name.",
    );
  return {
    storageKey,
    key: saved.key,
    ...(saved.picture ? { picture: saved.picture } : {}),
    createdAt: saved.createdAt,
  };
}

const FIRST_AGENT = "first-agent";

/** Whether this build wrote the ordinary copy of the first agent's request
 * saved at `storageKey`, so a copy that is gone since means the Stable build
 * took the request to completion. */
function wasMirrored(storageKey: string) {
  try {
    return (
      JSON.parse(localStorage.getItem(storageKey) ?? "null")?.mirrored === true
    );
  } catch {
    return false;
  }
}

/** Whether the request at `storageKey` is marked as copied, which is how this
 * build recognises that the Stable build completed it. */
function markMirrored(storageKey: string) {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? "null");
    if (!saved) return false;
    if (saved.mirrored !== true)
      localStorage.setItem(
        storageKey,
        JSON.stringify({ ...saved, mirrored: true }),
      );
    return true;
  } catch {
    return false;
  }
}

const ordinarySlot = (target: string, subject: string, name: string) =>
  PREFIX + scopeKey(target, subject, name);

/** The first agent's requests pending for the name, by community. One whose
 * ordinary copy has gone was taken to completion by the Stable build, which
 * clears only that copy, so it is retired here instead of replayed. */
function firstAgentIntents(target: string, subject: string, name: string) {
  const firstPrefix = `${ordinarySlot(target, subject, name).slice(0, -1)},${JSON.stringify(FIRST_AGENT)},`;
  const found: { community: string; intent: RegistrationIntent }[] = [];
  const completed: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const storageKey = localStorage.key(i);
    if (!storageKey?.startsWith(firstPrefix)) continue;
    try {
      const intent = savedIntent(storageKey);
      if (!intent) continue;
      if (
        wasMirrored(storageKey) &&
        validOrdinary(target, subject, name)?.key !== intent.key
      ) {
        completed.push(storageKey);
        continue;
      }
      found.push({
        community: JSON.parse(storageKey.slice(PREFIX.length))[4],
        intent,
      });
    } catch {
      // An unusable intent can't be replayed, so it doesn't hold the name.
    }
  }
  for (const storageKey of completed) localStorage.removeItem(storageKey);
  return found;
}

function validOrdinary(target: string, subject: string, name: string) {
  if (adopting(target, subject, name)) return undefined;
  try {
    return savedIntent(ordinarySlot(target, subject, name));
  } catch {
    return undefined;
  }
}

/** Whether the ordinary slot of the name holds a first agent's request kept
 * for the Stable build while the winner it named waits to be adopted. One
 * whose adoption has ended is released here. */
function adopting(target: string, subject: string, name: string) {
  const storageKey = ordinarySlot(target, subject, name);
  let saved: { key?: unknown; adopting?: unknown } | null;
  try {
    saved = JSON.parse(localStorage.getItem(storageKey) ?? "null");
  } catch {
    return false;
  }
  if (typeof saved?.adopting !== "string") return false;
  let pending: ReturnType<typeof pendingAdoption>;
  try {
    pending = pendingAdoption([target, subject, name, saved.adopting]);
  } catch {
    // The adoption's fate is unknown, so the request stays for Stable.
    return true;
  }
  if (pending?.request === saved.key) return true;
  localStorage.removeItem(storageKey);
  return false;
}

/** Keeps the ordinary copy of a first agent's request whose answer named
 * another device's winner in `community`, marked as waiting on that adoption,
 * and retires its other copies. The Stable build replays the copy's key, which
 * the provider answers with the winner, so it never registers another agent.
 * The copy is released once the adoption ends. A different request holding
 * the slot is never replaced. */
export function retainForAdoption(
  intent: RegistrationIntent,
  community: string,
) {
  try {
    const [target, subject, name] = JSON.parse(
      intent.storageKey.slice(PREFIX.length),
    );
    const slot = ordinarySlot(target, subject, name);
    const readKey = (storageKey: string) =>
      JSON.parse(localStorage.getItem(storageKey) ?? "null");
    const original = readKey(intent.storageKey);
    const held = readKey(slot);
    const firstPrefix = `${slot.slice(0, -1)},${JSON.stringify(FIRST_AGENT)},`;
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const storageKey = localStorage.key(i);
      if (
        storageKey?.startsWith(firstPrefix) &&
        readKey(storageKey)?.key === intent.key
      )
        localStorage.removeItem(storageKey);
    }
    if (held && held.key !== intent.key && validOrdinary(target, subject, name))
      return;
    const kept = held?.key === intent.key ? held : original;
    localStorage.setItem(
      slot,
      JSON.stringify({
        key: intent.key,
        createdAt: kept?.createdAt ?? intent.createdAt,
        ...((kept?.picture ?? intent.picture)
          ? { picture: kept?.picture ?? intent.picture }
          : {}),
        adopting: community,
      }),
    );
  } catch {
    // Unkept, the Stable build may register again; this build adopts anyway.
  }
}

/** Releases every request kept for an adoption of the account that has
 * ended. */
export function releaseAdoptions(target: string, subject: string) {
  const names = new Set<string>();
  for (let i = 0; i < localStorage.length; i++) {
    const storageKey = localStorage.key(i);
    if (!storageKey?.startsWith(PREFIX)) continue;
    try {
      const scope = JSON.parse(storageKey.slice(PREFIX.length));
      if (scope.length === 3 && scope[0] === target && scope[1] === subject)
        names.add(scope[2]);
    } catch {
      // Not a request this build reads.
    }
  }
  for (const name of names) adopting(target, subject, name);
}

/** Copies a first agent's request into the ordinary slot, which the Stable
 * build reads, so its retry replays the same key. Whether the copy now holds
 * and is tracked as the request's: it is not while another pending request
 * holds the slot, which is never replaced, or while either write fails. An expired or corrupt record
 * may be replaced. */
function mirror(
  target: string,
  subject: string,
  name: string,
  intent: RegistrationIntent,
): "held" | "occupied" | "failed" {
  if (adopting(target, subject, name))
    return keptKey(target, subject, name)?.key !== intent.key
      ? "occupied"
      : markMirrored(intent.storageKey)
        ? "held"
        : "failed";
  const held = validOrdinary(target, subject, name);
  if (held) {
    if (held.key !== intent.key) return "occupied";
    return markMirrored(intent.storageKey) ? "held" : "failed";
  }
  try {
    localStorage.setItem(
      ordinarySlot(target, subject, name),
      JSON.stringify({
        key: intent.key,
        createdAt: intent.createdAt,
        ...(intent.picture ? { picture: intent.picture } : {}),
      }),
    );
  } catch {
    return "failed";
  }
  return markMirrored(intent.storageKey) ? "held" : "failed";
}

/** An ordinary creation of this name that may have registered without its
 * response arriving. A first agent's request for the same name replays it
 * first, so one name never has two outstanding requests started apart. A
 * copy of a first agent's own request is not one. */
export function pendingOrdinary(
  target: string,
  subject: string,
  name: string,
): RegistrationIntent | undefined {
  const ordinary = validOrdinary(target, subject, name);
  return ordinary &&
    !firstAgentIntents(target, subject, name).some(
      ({ intent }) => intent.key === ordinary.key,
    )
    ? ordinary
    : undefined;
}

/** The community of a first agent's request in `community` that may have
 * registered without its response arriving. An ordinary creation of the same
 * name there replays it rather than allocate a second agent, unless a
 * different ordinary request is pending, which goes first. Another community's
 * request is never taken for it. */
export function pendingFirstAgent(
  target: string,
  subject: string,
  name: string,
  community: string,
): Readonly<{ community: string }> | undefined {
  const pending = firstAgentIntents(target, subject, name).find(
    (item) => item.community === community,
  );
  if (pendingOrdinary(target, subject, name)) return undefined;
  return pending && { community: pending.community };
}

/** Retires the first agent's request saved in `community`, whatever name it
 * was submitted with, with the ordinary copy the Stable build reads while it
 * holds that request's key: its agent was adopted from another device's
 * claim. Another community's request, and a different request for the name,
 * are left alone. */
export function retireFirstAgent(
  target: string,
  subject: string,
  community: string,
) {
  const requests: RegistrationIntent[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const storageKey = localStorage.key(i);
    if (!storageKey?.startsWith(PREFIX)) continue;
    try {
      const [saved, who, , kind, where] = JSON.parse(
        storageKey.slice(PREFIX.length),
      );
      if (
        saved !== target ||
        who !== subject ||
        kind !== FIRST_AGENT ||
        where !== community
      )
        continue;
      // Retired by its key alone: one past the replay window still holds its
      // name through the ordinary copy.
      const key = JSON.parse(localStorage.getItem(storageKey) ?? "null")?.key;
      if (typeof key === "string" && UUID.test(key))
        requests.push({ storageKey, key });
    } catch {
      // An unusable request can't be replayed, so nothing waits on it.
    }
  }
  for (const intent of requests) clearRegistration(intent);
}

/** The community whose first agent's request holds the ordinary slot of this
 * name, as its copy for the Stable build. An ordinary creation of the name
 * elsewhere would replay that request's key, which names another community's
 * agent, so it waits for that request to finish. */
export function firstAgentHoldingSlot(
  target: string,
  subject: string,
  name: string,
): string | undefined {
  const copy = validOrdinary(target, subject, name);
  return copy
    ? firstAgentIntents(target, subject, name).find(
        ({ intent }) => intent.key === copy.key,
      )?.community
    : undefined;
}

/** The community of the first agent's request saved under exactly `key` for
 * `name`, which a build that knows no first agents may have replayed and
 * recorded as an ordinary request. It names provenance only, so it is found
 * past the replay window too, and after the Stable build cleared its copy as
 * it began activation: asked only for an unfinished setup, which that build
 * did not complete. */
export function firstAgentRequest(
  target: string,
  subject: string,
  name: string,
  key: string,
): Readonly<{ community: string }> | undefined {
  const keyAt = (storageKey: string) => {
    try {
      return JSON.parse(localStorage.getItem(storageKey) ?? "null")?.key;
    } catch {
      return undefined;
    }
  };
  const firstPrefix = `${ordinarySlot(target, subject, name).slice(0, -1)},${JSON.stringify(FIRST_AGENT)},`;
  for (let i = 0; i < localStorage.length; i++) {
    const storageKey = localStorage.key(i);
    if (!storageKey?.startsWith(firstPrefix) || keyAt(storageKey) !== key)
      continue;
    return { community: JSON.parse(storageKey.slice(PREFIX.length))[4] };
  }
  return undefined;
}

/** The community of the first agent's request `intent` replays, by its key
 * and the name it was saved under. */
export function requestFirstAgent(intent: RegistrationIntent) {
  try {
    const [target, subject, name] = JSON.parse(
      intent.storageKey.slice(PREFIX.length),
    );
    return firstAgentRequest(target, subject, name, intent.key);
  } catch {
    return undefined;
  }
}

/** Persist only the intent, never the credential or owner proof. */
export function registrationIntent(
  target: string,
  subject: string,
  name: string,
  picture?: string,
  first?: Readonly<{ community: string }>,
): RegistrationIntent {
  // A first agent's request differs from an ordinary one, and from another
  // community's, so none of them may replay another's key.
  const storageKey =
    PREFIX +
    (first
      ? JSON.stringify([target, subject, name, FIRST_AGENT, first.community])
      : scopeKey(target, subject, name));
  if (!first && adopting(target, subject, name))
    throw new Error(
      "Your agent from another device with this name is waiting to be opened. Open it in Agents, or choose a different name. No new agent was registered.",
    );
  const saved =
    savedIntent(storageKey) ??
    (first && resumeKept(target, subject, name, storageKey, first.community));
  const intent = saved || create(storageKey, picture);
  if (first) requireMirror(target, subject, name, intent);
  return intent;
}

function keptKey(target: string, subject: string, name: string) {
  try {
    const kept = JSON.parse(
      localStorage.getItem(ordinarySlot(target, subject, name)) ?? "null",
    );
    return typeof kept?.adopting === "string" ? kept : undefined;
  } catch {
    return undefined;
  }
}

/** The request kept for the community's pending adoption, which a first agent
 * created again with the name replays rather than send a new key. */
function resumeKept(
  target: string,
  subject: string,
  name: string,
  storageKey: string,
  community: string,
) {
  if (!adopting(target, subject, name)) return undefined;
  const kept = keptKey(target, subject, name);
  if (kept?.adopting !== community) return undefined;
  try {
    localStorage.setItem(
      storageKey,
      JSON.stringify({
        key: kept.key,
        createdAt: kept.createdAt,
        ...(kept.picture ? { picture: kept.picture } : {}),
      }),
    );
  } catch {
    throw new Error(
      "Could not save the pending creation. No new agent was registered.",
    );
  }
  return savedIntent(storageKey);
}

function create(storageKey: string, picture?: string): RegistrationIntent {
  const now = Date.now();
  const key = crypto.randomUUID();
  try {
    localStorage.setItem(
      storageKey,
      JSON.stringify({ key, createdAt: now, ...(picture ? { picture } : {}) }),
    );
  } catch {
    throw new Error(
      "Could not save the pending creation. No new agent was registered.",
    );
  }
  return {
    storageKey,
    key,
    ...(picture ? { picture } : {}),
    createdAt: now,
  };
}

/** A first agent's request is sent only once the Stable build could replay it,
 * so a downgrade never makes a second agent. Until then the request is kept
 * and a retry repairs the copy under the same key. */
function requireMirror(
  target: string,
  subject: string,
  name: string,
  intent: RegistrationIntent,
) {
  const outcome = mirror(target, subject, name, intent);
  if (outcome === "occupied")
    throw new Error(
      "Another creation with this name is still pending. Retry it first. No new agent was registered.",
    );
  if (outcome === "failed")
    throw new Error(
      "Could not save a copy of the pending creation for the older version of Buzz. No new agent was registered. Try again.",
    );
}

/** Whether `intent` may be too old for Beekeeper to replay: by its own age,
 * else, for an intent saved without one, by its pending creation's. An age
 * neither records, or one in the future, can't be shown to be inside the
 * window. */
export function registrationExpired(intent: RegistrationIntent) {
  let createdAt = intent.createdAt;
  if (createdAt === undefined)
    try {
      const saved = JSON.parse(
        localStorage.getItem(intent.storageKey) ?? "null",
      );
      if (saved?.key === intent.key) createdAt = saved.createdAt;
    } catch {
      // Unreadable, so its age is unknown.
    }
  const now = Date.now();
  return (
    typeof createdAt !== "number" ||
    !Number.isFinite(createdAt) ||
    createdAt > now ||
    now - createdAt >= RETRY_WINDOW
  );
}

/** Retires `intent` and every other copy of the same request for the name:
 * the first agent's own, in any community, and the ordinary one the Stable
 * build reads. Each goes only while it holds the request's key, so a
 * different request's record is never touched. */
export function clearRegistration(intent: RegistrationIntent) {
  const removeIfKey = (storageKey: string) => {
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) ?? "null");
      if (saved?.key === intent.key) localStorage.removeItem(storageKey);
    } catch {
      // Retaining a completed key is safe: the server replays the same identity.
    }
  };
  removeIfKey(intent.storageKey);
  try {
    const [target, subject, name] = JSON.parse(
      intent.storageKey.slice(PREFIX.length),
    );
    removeIfKey(ordinarySlot(target, subject, name));
    const firstPrefix = `${ordinarySlot(target, subject, name).slice(0, -1)},${JSON.stringify(FIRST_AGENT)},`;
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const storageKey = localStorage.key(i);
      if (storageKey?.startsWith(firstPrefix)) removeIfKey(storageKey);
    }
    // What was pending beside it is still recoverable by Stable, too.
    const [other] = firstAgentIntents(target, subject, name);
    if (other) mirror(target, subject, name, other.intent);
  } catch {
    // The copy only helps the Stable build recover.
  }
}

/** `intent` pointed at the ordinary copy the Stable build reads, when this
 * build wrote one for it, so that build's completion of a saved setup retires
 * the very record it would replay. */
export function legacyReadable(intent: RegistrationIntent): RegistrationIntent {
  try {
    const [target, subject, name, kind] = JSON.parse(
      intent.storageKey.slice(PREFIX.length),
    );
    if (kind !== FIRST_AGENT) return intent;
    const copy = validOrdinary(target, subject, name);
    return copy?.key === intent.key ? copy : intent;
  } catch {
    return intent;
  }
}
