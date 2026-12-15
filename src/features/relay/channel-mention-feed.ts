import { type ActivityApiHost, activityApiSupported } from "./activity-api.ts";
import type { RelayEvent } from "./events";
import { channelMention } from "./channel-mention.ts";

/** NIP-11 name of the opt-in `/buzz/v1` recipient evidence read. */
export const CHANNEL_MENTIONS_EXTENSION = "buzz-v1-channel-mentions";

/** Version-2 `/buzz/v1` that also lists the channel evidence addition. */
export function channelMentionEvidenceSupported(info: unknown): boolean {
  if (!activityApiSupported(info)) return false;
  const names = (info as { supported_extensions?: unknown })
    .supported_extensions;
  return Array.isArray(names) && names.includes(CHANNEL_MENTIONS_EXTENSION);
}
type Recipient = Readonly<{
  id: string;
  channelId: string;
  rootId?: string;
  channel: boolean;
}>;
const hex = /^[0-9a-f]{64}$/;
const channelId = /^[a-zA-Z0-9_-]{1,128}$/;
const cursorPattern = /^[A-Za-z0-9_-]{1,512}$/;
/** Recipient evidence has no server unread or mute fields. */
export function parseMentionEvidence(value: unknown): {
  rows: Recipient[];
  next: string | null;
} {
  if (!value || typeof value !== "object")
    throw new Error("Invalid mention evidence");
  const { rows, next } = value as Record<string, unknown>;
  if (
    !Array.isArray(rows) ||
    rows.length > 100 ||
    !(next === null || (typeof next === "string" && cursorPattern.test(next)))
  )
    throw new Error("Invalid mention evidence page");
  const ids = new Set<string>();
  return {
    next,
    rows: rows.map((raw: unknown) => {
      if (!raw || typeof raw !== "object")
        throw new Error("Invalid mention recipient");
      const row = raw as Record<string, unknown>;
      if (
        row.kind !== "mention" ||
        typeof row.id !== "string" ||
        !hex.test(row.id) ||
        ids.has(row.id) ||
        typeof row.channel_id !== "string" ||
        !channelId.test(row.channel_id) ||
        (row.root_id !== undefined &&
          (typeof row.root_id !== "string" || !hex.test(row.root_id))) ||
        !["direct", "channel"].includes(String(row.mention_kind)) ||
        (row.mention_kind === "channel" && row.audience !== "people")
      )
        throw new Error("Invalid mention recipient");
      ids.add(row.id);
      return {
        id: row.id,
        channelId: row.channel_id,
        ...(typeof row.root_id === "string" ? { rootId: row.root_id } : {}),
        channel: row.mention_kind === "channel",
      };
    }),
  };
}

/** A bounded walk keeps its continuation rather than treating sparse pages as empty. */
export function createChannelMentionFeed({
  host,
  viewer,
  muted,
  read,
  retain,
}: {
  host: ActivityApiHost;
  viewer: string;
  muted: (channel: string) => boolean;
  read: (
    ids: readonly string[],
    signal: AbortSignal,
  ) => Promise<readonly RelayEvent[]>;
  retain: (events: readonly RelayEvent[]) => void;
}) {
  let next: string | null | undefined;
  return {
    async read(
      reset: boolean,
      signal: AbortSignal,
      prepare: (ids: readonly string[]) => void,
    ) {
      let cursor = reset ? undefined : next;
      const selected: Recipient[] = [];
      const cursors = new Set<string>();
      for (
        let page = 0;
        page < 4 && cursor !== null && selected.length < 50;
        page++
      ) {
        const path = `/me/mentions?include_channel_mentions=true&limit=100${cursor ? `&before=${cursor}` : ""}`;
        const response = await host.request(path, undefined, signal);
        if (!response.ok)
          throw new Error(`Mention history unavailable (${response.status})`);
        const text = await response.text();
        if (text.length > 256 * 1024)
          throw new Error("Mention evidence exceeds the read budget");
        const parsed = parseMentionEvidence(JSON.parse(text));
        if (parsed.next && (parsed.next === cursor || cursors.has(parsed.next)))
          throw new Error("Mention history did not advance");
        if (parsed.next) cursors.add(parsed.next);
        selected.push(
          ...parsed.rows.filter((row) => !row.channel || !muted(row.channelId)),
        );
        cursor = parsed.next;
      }
      const ids = [
        ...new Set(
          selected.flatMap((row) => [
            row.id,
            ...(row.rootId ? [row.rootId] : []),
          ]),
        ),
      ];
      prepare(selected.map((row) => row.id));
      const events: RelayEvent[] = [];
      for (let at = 0; at < ids.length; at += 100)
        events.push(...(await read(ids.slice(at, at + 100), signal)));
      const records = new Map(selected.map((row) => [row.id, row]));
      const verified = events.filter((event) => {
        const row = records.get(event.id);
        if (!row) return false;
        const hs = event.tags.filter(([key]) => key === "h");
        if (hs.length !== 1 || hs[0]?.[1] !== row.channelId) return false;
        return row.channel
          ? channelMention(event) === "people"
          : event.tags.some(([k, v]) => k === "p" && v === viewer);
      });
      retain(verified.filter((event) => records.get(event.id)?.channel));
      next = cursor;
      return { events: verified, more: cursor !== null };
    },
  };
}
