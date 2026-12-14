import type { VirtualizerHandle } from "virtua";
import type { ChannelMessage, Profile } from "../relay/contracts";
import type { ChannelQueries } from "../relay/contracts";

/** Number of recently visited channels whose Virtua row heights stay cached. */
export const GEOMETRY_CACHE_LIMIT = 16;

type Entry = {
  signature: string;
  width: number;
  cache: VirtualizerHandle["cache"];
};

/** Identity/session-scoped and bounded. Event content (not IDs alone) and exact layout width
 * invalidate measurements. Weak ownership releases geometry with the query session. */
const sessions = new WeakMap<ChannelQueries, Map<string, Entry>>();
export function geometryFor(queries: ChannelQueries) {
  const entries = sessions.get(queries) ?? new Map<string, Entry>();
  sessions.set(queries, entries);
  return {
    /** The signature is built only when a saved entry could match it. */
    get(channelId: string, signature: () => string, width: number) {
      const entry = entries.get(channelId);
      if (entry?.width !== width || entry.signature !== signature())
        return undefined;
      // Refresh LRU position so frequently revisited channels stay warm.
      entries.delete(channelId);
      entries.set(channelId, entry);
      return entry.cache;
    },
    set(
      channelId: string,
      signature: string,
      width: number,
      cache: VirtualizerHandle["cache"],
    ) {
      entries.delete(channelId);
      entries.set(channelId, { signature, width, cache });
      while (entries.size > GEOMETRY_CACHE_LIMIT) {
        const first = entries.keys().next().value;
        if (first === undefined) break;
        entries.delete(first);
      }
    },
  };
}

/** Four independent 32-bit FNV/Murmur-style lanes (128-bit digest) so large
 * markdown channels hash into a fixed 32-byte key instead of concatenating
 * multi-hundred-kilobyte JSON strings. */
type Digest = [number, number, number, number];
function createDigest(): Digest {
  return [0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35];
}
function mixCode(d: Digest, code: number) {
  d[0] = Math.imul(d[0] ^ code, 0x01000193) >>> 0;
  d[1] = Math.imul(d[1] ^ (code + 0x9e37), 0x85ebca6b) >>> 0;
  d[2] = Math.imul((d[2] + code) ^ (d[2] >>> 13), 0xc2b2ae35) >>> 0;
  d[3] = Math.imul(d[3] ^ code ^ (d[0] >>> 16), 0x27d4eb2f) >>> 0;
}
function mixString(d: Digest, value: string | undefined) {
  if (value === undefined) {
    mixCode(d, 0xfffe);
    return;
  }
  mixCode(d, value.length);
  for (let i = 0; i < value.length; i++) mixCode(d, value.charCodeAt(i));
  mixCode(d, 0xffff);
}
function mixProfile(d: Digest, profile: Profile | undefined) {
  if (!profile) {
    mixCode(d, 0xfffd);
    return;
  }
  let cached = profileDigests.get(profile);
  if (!cached) {
    cached = hashString(JSON.stringify(profile));
    profileDigests.set(profile, cached);
  }
  mixString(d, cached);
}
function formatDigest(d: Digest) {
  return `${d[0].toString(16).padStart(8, "0")}${d[1].toString(16).padStart(8, "0")}${d[2].toString(16).padStart(8, "0")}${d[3].toString(16).padStart(8, "0")}`;
}
function hashString(value: string) {
  const d = createDigest();
  mixString(d, value);
  return formatDigest(d);
}

const eventDigests = new WeakMap<ChannelMessage, string>();
const profileDigests = new WeakMap<Profile, string>();

export const geometrySignature = (
  events: readonly ChannelMessage[],
  profiles: ReadonlyMap<string, Profile>,
  resolveName?: (id: string, fallback: string) => string,
) => {
  const digest = createDigest();
  mixCode(digest, events.length);
  for (const event of events) {
    let eventHash = eventDigests.get(event);
    if (!eventHash) {
      eventHash = hashString(JSON.stringify(event));
      eventDigests.set(event, eventHash);
    }
    mixString(digest, eventHash);
    if (event.membership) {
      const actor = event.membership.actor;
      const target = event.membership.target;
      const actorProfile = profiles.get(actor);
      const targetProfile = profiles.get(target);
      if (resolveName) {
        mixString(digest, resolveName(actor, actorProfile?.name ?? actor));
        mixString(digest, resolveName(target, targetProfile?.name ?? target));
      }
      mixProfile(digest, actorProfile);
      mixProfile(digest, targetProfile);
    } else {
      const authorProfile = profiles.get(event.authorId);
      if (resolveName) {
        mixString(
          digest,
          resolveName(event.authorId, authorProfile?.name ?? event.authorId),
        );
        if (event.workflowOwnerId) {
          const ownerProfile = profiles.get(event.workflowOwnerId);
          mixString(
            digest,
            resolveName(
              event.workflowOwnerId,
              ownerProfile?.name ?? event.workflowOwnerId,
            ),
          );
        }
        for (const id of event.mentions)
          mixString(digest, resolveName(id, profiles.get(id)?.name ?? id));
        if (event.mentionReferences)
          for (const id of event.mentionReferences)
            mixString(digest, resolveName(id, profiles.get(id)?.name ?? id));
      } else if (event.workflowOwnerId) {
        mixString(digest, profiles.get(event.workflowOwnerId)?.name);
      }
      mixProfile(digest, authorProfile);
    }
  }
  return formatDigest(digest);
};
