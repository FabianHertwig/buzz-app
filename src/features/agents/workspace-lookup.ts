import { regionLabels } from "../solo/region-labels";
import { channelIdentity } from "../relay/channel-labels";
import {
  metadataName,
  openMetadata,
  soloChannelMetadata,
} from "../relay/discovery";
import { type RelayEvent, hasTag, newer, tag } from "../relay/events";
import { rosterSigner } from "../relay/membership-authority";
import { scanRelayEvents } from "../relay/scan-events";
import type { SidebarGroups } from "../relay/sidebar-preferences";

export type WorkspaceSummary = Readonly<{ id: string; name: string }>;
export type WorkspaceInventory = Readonly<{
  workspace: WorkspaceSummary;
  complete: boolean;
  conversations: readonly Readonly<{
    id: string;
    name: string;
    type: string;
    archived: boolean;
    url: string;
  }>[];
}>;

/** What the viewer's discovery says about a channel's roster. */
export type Rosters = Readonly<{
  /** The list that counts now, from local evidence alone: it never reads.
   * `undefined` is unconfirmed (not settled, or none held), never a "no". */
  held(channel: string): RelayEvent | undefined;
  /** The list that counts now for one channel, reading to settle it. Resolves
   * `undefined` when the viewer's relay shows nothing of the channel; rejects
   * when it can't be confirmed. */
  settled(channel: string): Promise<RelayEvent | undefined>;
  /** Throws the listing's own error once it is cancelled or its community
   * binding has changed. A listing that passes survives a failed roster
   * read. Absent, none can. */
  fence?(): void;
}>;

/** The signed-in host joins its filing to metadata read under the agent key.
 * Whoever signs a channel's list decides who is in it, the agent and the
 * owner each judged against the same list. Where that is the relay, a listing
 * reads the relay's own list; where the metadata names an authority, only the
 * list the viewer's discovery accepted counts (`rosters`). */
export function workspaceLookups(
  filing: Pick<SidebarGroups, "sections" | "assignments">,
  agent: string,
  owner: string,
  authority: string,
  read: (filters: readonly object[]) => Promise<readonly RelayEvent[]>,
  rosters: Rosters,
  /** The relay supports NIP-MA. Without it the relay signs every list, whatever
   * a channel's metadata names. */
  membershipAuthority = false,
) {
  const query = async (
    filters: readonly object[],
    authors: readonly string[] = [authority],
  ) =>
    read(
      filters.map((filter) => ({
        ...filter,
        authors,
        consistency: "strong",
      })),
    );
  const workspace = (id: string | undefined): WorkspaceSummary | undefined => {
    const section = filing.sections.find((section) => section.id === id);
    return section && { id: section.id, name: section.name };
  };
  const regional = (event: RelayEvent) =>
    regionLabels(channelIdentity(event).labels).length > 0;
  const unlisted = (event: RelayEvent) =>
    event.tags.some(([key]) => key === "unlisted");
  const both = (roster: RelayEvent) =>
    hasTag(roster, "p", agent) && hasTag(roster, "p", owner);

  return {
    async conversations(
      id: string,
      includeArchived: boolean,
    ): Promise<WorkspaceInventory> {
      const selected = workspace(id);
      if (!selected) throw new Error("No such workspace; use workspace_list");
      // Query ordinary agent discovery. A relay request naming the filed IDs
      // would disclose which conversations the owner grouped together.
      const candidates = new Map<string, RelayEvent>();
      // Every visible channel's keys, filed here or not: naming only this
      // workspace's would disclose its filing too.
      const visible: { channel: string; signer: string }[] = [];
      const metadataComplete = await scanRelayEvents(
        query,

        { kinds: [39000] },

        (event) => {
          const channel = tag(event, "d");
          if (event.pubkey === authority && event.kind === 39000 && channel)
            visible.push({
              channel,
              signer: rosterSigner(event, authority, membershipAuthority),
            });
          if (
            event.pubkey === authority &&
            event.kind === 39000 &&
            channel &&
            filing.assignments[channel] === id &&
            !candidates.has(channel)
          )
            candidates.set(channel, event);
          return true;
        },
      );
      // The relay, each visible channel's named authority, and whoever signed
      // the list the viewer holds for it (a retained handoff's outgoing
      // authority), so each list that could be the held one is asked for.
      const signers = new Set([authority]);
      for (const { channel, signer } of visible) {
        signers.add(signer);
        const held = rosters.held(channel);
        if (held) signers.add(held.pubkey);
      }
      // The agent's own view of the lists that name it: one broad scan by the
      // agent's key, which names no filed channel and runs for every listing.
      // It decides a channel the relay signs for. Under a named authority, the
      // list the viewer's discovery holds counts only if this scan returned
      // that very list.
      let agentLists: Promise<Map<string, Map<string, RelayEvent>>> | undefined;
      let agentListsComplete = true;
      const listsNamingAgent = () =>
        (agentLists ??= (async () => {
          const found = new Map<string, Map<string, RelayEvent>>();
          try {
            agentListsComplete = await scanRelayEvents(
              (filters) => query(filters, [...signers]),

              { kinds: [39002], "#p": [agent] },

              (event) => {
                const channel = tag(event, "d");
                if (
                  channel &&
                  event.kind === 39002 &&
                  signers.has(event.pubkey) &&
                  hasTag(event, "p", agent)
                ) {
                  // An author's newest list for the channel is the one it
                  // stands by.
                  const byAuthor = found.get(channel) ?? new Map();
                  found.set(channel, byAuthor);
                  byAuthor.set(
                    event.pubkey,
                    newer(byAuthor.get(event.pubkey), event),
                  );
                }
                return true;
              },
            );
          } catch (error) {
            // A failed read is incomplete coverage, not a reason to lose what
            // the metadata scan settled: nothing the scan found counts, so
            // every entry that needs a roster is deferred. Cancellation and a
            // lost community binding still throw.
            if (!rosters.fence) throw error;
            rosters.fence();
            found.clear();
            agentListsComplete = false;
          }
          return found;
        })());
      // Scanned whether or not a filed channel needs it, so what the relay is
      // asked never depends on how channels are filed.
      await listsNamingAgent();
      const conversations = [];
      // A filed channel whose current list can't be confirmed now is left out,
      // and the listing says it is incomplete. This never reads to settle one,
      // since a read by id would name the channels filed in this workspace to
      // the relay.
      let confirmed = true;
      for (const [channel, event] of candidates) {
        if (regional(event)) continue;
        const open = openMetadata(event);
        // An open channel that isn't unlisted is listed without a roster;
        // any other needs the agent (and, if private, the owner) on one.
        if (!open || unlisted(event)) {
          const byAuthor = (await listsNamingAgent()).get(channel);
          const seen = [...(byAuthor?.values() ?? [])];
          if (
            rosterSigner(event, authority, membershipAuthority) === authority
          ) {
            // The relay serves its own current list, so what the scan found is
            // the answer, a "no" included, even when the viewer's discovery
            // holds nothing (as once the owner has left).
            const own = byAuthor?.get(authority);
            // Two things make it unconfirmed instead. Another key's list newer
            // than anything the relay signed: an authority took over after the
            // metadata was read. (An older one is from before the channel was
            // handed back to the relay.)
            const last = own ?? event;
            const tookOver = (list: RelayEvent) =>
              list.pubkey !== authority && newer(last, list) === list;
            // Or no list of the relay's while the viewer still holds one that
            // would list the channel: the relay retired or re-signed its list
            // while the scan was paging, or the scan never asked the new
            // authority.
            const held = own ? undefined : rosters.held(channel);
            if (
              seen.some(tookOver) ||
              (held &&
                (held.pubkey === authority || tookOver(held)) &&
                hasTag(held, "p", agent) &&
                (open || both(held)))
            ) {
              confirmed = false;
              continue;
            }
            if (!own || (!open && !both(own))) continue;
          } else {
            // Listed only by the current list: the agent's scan returned the
            // exact list the viewer's discovery holds, and no list from any
            // author the scan asked supersedes it. Anything else (another,
            // newer or no list, or a successor `#p` could hide) is deferred.
            // Decided from the list held now, after the scan: discovery may have
            // taken a newer one while it was in flight.
            const roster = rosters.held(channel);
            if (
              !roster ||
              !seen.some((list) => list.id === roster.id) ||
              seen.some(
                (list) => list.id !== roster.id && newer(roster, list) === list,
              )
            ) {
              confirmed = false;
              continue;
            }
            if (!hasTag(roster, "p", agent) || (!open && !both(roster)))
              continue;
          }
        }
        const archived = event.tags.some(([key]) => key === "archived");
        if (archived && !includeArchived) continue;
        conversations.push({
          id: channel,
          name: metadataName(event) ?? "",
          type: soloChannelMetadata(event)
            ? "solo"
            : (tag(event, "t") ?? "stream"),
          archived,
          url: `buzz://channel/${encodeURIComponent(channel)}`,
        });
      }
      return {
        workspace: selected,
        conversations,
        complete: confirmed && metadataComplete && agentListsComplete,
      };
    },
    async locate(channel: string): Promise<WorkspaceSummary | null> {
      // This ID comes from the caller. Run the same read for filed and unfiled
      // IDs so the request itself does not disclose whether a filing exists.
      const events = await query([
        { kinds: [39000], "#d": [channel], limit: 1 },
      ]);
      const metadata = events.find(
        (event) =>
          event.kind === 39000 &&
          event.pubkey === authority &&
          tag(event, "d") === channel,
      );
      if (!metadata || regional(metadata)) return null;
      if (!openMetadata(metadata)) {
        // One channel: it may read to settle, and rejects when it can't.
        const roster = await rosters.settled(channel);
        if (!roster || !both(roster)) return null;
      }
      return workspace(filing.assignments[channel]) ?? null;
    },
  };
}
