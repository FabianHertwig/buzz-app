import { regionLabels } from "../solo/region-labels";
import { getEventHash, verifyEvent, type EventTemplate } from "nostr-tools";
import type { RelayReader } from "./reader";
import type { ChannelQueries, ChannelSummary } from "./contracts";
import { retryRead } from "./read-retry";
import type { RelayWriter } from "./transport";
import type { RelayEvent } from "./events";
import { PublishRejected } from "./outbox";
import {
  lifecycleChannelId,
  lifecycleRecord,
  lifecycleSettings,
} from "./channel-lifecycle-protocol";
import {
  conversionNoticeTemplate,
  convertsDirectMessage,
  detailsSettings,
  detailsTemplate,
  directMessageConversionTemplate,
  embeddedConversionNotice,
  sameLabels,
  validateDetailsDraft,
  summaryAccess,
  type ChannelAccess,
  type ChannelDetails,
  type ChannelDetailsDraft,
} from "./channel-details-protocol";
import { channelIdentityUnsupported } from "./channel-labels";
import { SOLO_NAMED_LABEL, soloLabels } from "../solo/labels";

export type DetailsAttempt = Readonly<{
  draft: ChannelDetailsDraft;
  status: "saving" | "unconfirmed";
  automaticName?: true;
}>;
type ChannelNames = Pick<ChannelQueries, "get" | "subscribeList">;

export interface ChannelDetailsCapability {
  readonly available: boolean;
  load(id: string, signal?: AbortSignal): Promise<ChannelDetails>;
  /** Present when this capability's edit rule matches the summary's, so access
   * can show without a read. Absent, callers read details. */
  summaryAccess?(channel: ChannelSummary): ChannelAccess | undefined;
  save(
    base: ChannelDetails,
    draft: ChannelDetailsDraft,
    signal?: AbortSignal,
    /** Checked synchronously right before publishing; false publishes nothing. */
    active?: () => boolean,
    /** Name edit from this session, either automatic or from the Solo editor. */
    rename?: ChannelNames | "automatic",
  ): Promise<void>;
  /** An in-memory revision of a matching title change initiated here. */
  localRename?(id: string, name: string): number | undefined;
  check(id: string, signal?: AbortSignal): Promise<ChannelDetails | undefined>;
  /** Turn a group DM into a private channel in place, keeping its history and
   * members. One way. Present only when the relay supports it. The viewer's
   * message explaining the change is signed first and sent inside the
   * conversion, so the relay stores both or neither. Repeating it after an
   * uncertain result checks first and never converts twice. Rejects with
   * `AlreadyConverted` when the conversation became a channel some other
   * way. */
  convertDirectMessage?(
    id: string,
    name: string,
    signal?: AbortSignal,
  ): Promise<void>;
  /** Who converted this channel from a group DM with the conversion that
   * stored the message `notice`, and the name they signed; undefined when no
   * stored conversion carries that message. A proof is read once, then
   * remembered: a stored event never changes. */
  conversionProof?(
    id: string,
    notice: string,
    signal?: AbortSignal,
  ): Promise<ConversionProof | undefined>;
  /** Changes when a proof that was missing or could not be read is worth
   * asking for again: after a reconnect, and once channels are listed.
   * Read it with `subscribe`. */
  conversionProofEpoch?(): number;
  /** Reads the conversation again and, where it is no longer a DM, lists it
   * as the channel it is, with its members' roles. */
  listConverted?(id: string, signal?: AbortSignal): Promise<void>;
  snapshot(id: string): DetailsAttempt | undefined;
  subscribe(listener: () => void): () => void;
}
/** What a stored conversion proves: its signer and the channel name they
 * gave. */
export type ConversionProof = Readonly<{ by: string; name: string }>;
/** The conversation is a channel already, and not by this attempt. Nothing
 * is left to convert, so trying again cannot help. */
export class AlreadyConverted extends PublishRejected {
  constructor(reason?: string) {
    super("This conversation was already converted to a channel.", reason);
  }
}
const uncertain =
  "The change may have been saved. Check its status before trying again.";

function matchesDetails(details: ChannelDetails, draft: ChannelDetailsDraft) {
  return (
    details.name === draft.name &&
    details.description === draft.description &&
    details.visibility === draft.visibility &&
    details.ttlSeconds === draft.ttlSeconds &&
    (draft.joinRole === undefined || details.joinRole === draft.joinRole) &&
    (draft.labels === undefined ||
      sameLabels(draft.labels, details.labels ?? []))
  );
}

function onlyAutomaticNameChanged(before: RelayEvent, after: RelayEvent) {
  // A rename can refresh the derived expiry deadline or add an empty about
  // tag. Compare the configured lifetime and all other signed metadata.
  const otherTags = (event: RelayEvent) =>
    event.tags
      .filter(
        (tag) =>
          tag[0] !== "name" &&
          tag[0] !== "ttl_deadline" &&
          !(
            tag.length === 2 &&
            ((tag[0] === "t" && tag[1] === SOLO_NAMED_LABEL) ||
              (tag[0] === "about" && tag[1] === ""))
          ),
      )
      .map((tag) => JSON.stringify(tag))
      .sort();
  return (
    before.content === after.content &&
    JSON.stringify(otherTags(before)) === JSON.stringify(otherTags(after))
  );
}

/** Session owns uncertain intent through panel close/reopen; no automatic publication retry. */
export function createChannelDetails({
  reader,
  writer,
  messages,
  labels = false,
  directMessageConversion = false,
  viewer,
  relayAuthor,
  canAccess,
  acceptDiscovery,
}: {
  reader?: RelayReader | undefined;
  writer?: RelayWriter | undefined;
  /** Signs the viewer's ordinary messages: a conversion's notice. */
  messages?: Pick<RelayWriter, "sign"> | undefined;
  /** The relay keeps channel labels (NIP-CL). Without it, label edits are refused. */
  labels?: boolean;
  /** The relay converts group DMs to private channels (`buzz-dm-convert`). */
  directMessageConversion?: boolean;
  viewer: string;
  relayAuthor: string;
  canAccess(id: string): boolean;
  acceptDiscovery(events: readonly RelayEvent[]): void;
}) {
  let closed = false;
  const attempts = new Map<string, DetailsAttempt>();
  const automaticSaves = new Map<string, Promise<void>>();
  const automaticRevisions = new Map<
    string,
    { before: string; after: string }
  >();
  const manualNames = new Map<
    string,
    { name: string; previous?: string | undefined; revision: number }
  >();
  let renameRevision = 0;
  let unsubscribeNames: (() => void) | undefined;
  const controllers = new Set<AbortController>();
  const listeners = new Set<() => void>();
  function emit() {
    for (const listener of listeners) listener();
  }
  function forgetManualName(id: string) {
    manualNames.delete(id);
    if (!manualNames.size) {
      unsubscribeNames?.();
      unsubscribeNames = undefined;
    }
  }
  function rememberManualName(
    channels: ChannelNames,
    id: string,
    previous: string,
    name: string,
  ) {
    if (channels.get?.(id)?.name !== previous) return;
    manualNames.set(id, { name, previous, revision: ++renameRevision });
    unsubscribeNames ??= channels.subscribeList(() => {
      for (const [id, rename] of manualNames) {
        const current = channels.get?.(id)?.name;
        if (current === rename.name) rename.previous = undefined;
        else if (current === undefined || current !== rename.previous)
          forgetManualName(id);
      }
    });
  }
  function assertAccess(id: string) {
    if (closed || !canAccess(id))
      throw new Error("Channel access changed. Reopen channel settings.");
  }
  async function owned<T>(
    id: string,
    work: (signal: AbortSignal) => Promise<T>,
    caller?: AbortSignal,
  ) {
    lifecycleChannelId(id);
    assertAccess(id);
    const controller = new AbortController();
    controllers.add(controller);
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(20_000),
      ...(caller ? [caller] : []),
    ]);
    try {
      signal.throwIfAborted();
      return await work(signal);
    } finally {
      controllers.delete(controller);
    }
  }
  async function read(id: string, signal: AbortSignal) {
    if (!reader)
      throw new Error("Channel editing is unavailable on this connection.");
    assertAccess(id);
    const events = await reader.read(
      [39000, 39001, 39002].map((kind) => ({
        kinds: [kind],
        consistency: "strong" as const,
        authors: [relayAuthor],
        "#d": [id],
        limit: 1,
      })),
      { signal, fresh: true, priority: "foreground" },
    );
    signal.throwIfAborted();
    assertAccess(id);
    if (events.some((event) => ![39000, 39001, 39002].includes(event.kind)))
      throw new Error("Unexpected channel details response.");
    return detailsSettings(events, id, viewer, relayAuthor);
  }
  async function confirm(
    id: string,
    draft: ChannelDetailsDraft,
    signal: AbortSignal,
  ) {
    const { details, metadata } = await read(id, signal);
    acceptDiscovery([metadata]);
    signal.throwIfAborted();
    assertAccess(id);
    if (!matchesDetails(details, draft)) throw new Error(uncertain);
    return { details, metadata };
  }
  /** The conversation as the relay holds it now. Once that is no longer a
   * DM, its details and its members' roles are listed together, here, before
   * anything else is asked: every path that learns of a conversion reads
   * through this. */
  async function current(id: string, signal: AbortSignal) {
    if (!reader)
      throw new Error("Channel editing is unavailable on this connection.");
    const events = await reader.read(
      [39000, 39001, 39002].map((kind) => ({
        kinds: [kind],
        consistency: "strong" as const,
        authors: [relayAuthor],
        "#d": [id],
        limit: 1,
      })),
      { signal, fresh: true, priority: "foreground" },
    );
    signal.throwIfAborted();
    assertAccess(id);
    const { details, metadata } = detailsSettings(
      events,
      id,
      viewer,
      relayAuthor,
    );
    const { channelType } = lifecycleSettings(events, id, viewer, relayAuthor);
    if (channelType !== "dm")
      acceptDiscovery([
        metadata,
        ...[39001, 39002].flatMap(
          (kind) => lifecycleRecord(events, kind, id, relayAuthor) ?? [],
        ),
      ]);
    return { details, channelType };
  }
  async function convertDirectMessage(
    channelId: string,
    name: string,
    caller?: AbortSignal,
  ) {
    const id = lifecycleChannelId(channelId);
    if (!writer || !reader || !messages)
      throw new Error("Channel editing is unavailable on this connection.");
    if (attempts.has(id))
      throw new Error("Check the previous change before converting.");
    const converting = reader;
    const signer = writer;
    const noticeSigner = messages;
    return owned(
      id,
      async (signal) => {
        const state = () => current(id, signal);
        // The viewer's own stored conversion under this name.
        const converted = async () => {
          const stored = await converting.read(
            [
              {
                kinds: [9002],
                consistency: "strong" as const,
                authors: [viewer],
                "#h": [id],
                limit: 20,
              },
            ],
            { signal, fresh: true, priority: "foreground" },
          );
          signal.throwIfAborted();
          return stored.some(
            (event) =>
              event.pubkey === viewer &&
              convertsDirectMessage(event) &&
              event.tags.some(
                ([key, value]) => key === "name" && value === name,
              ),
          );
        };
        const before = await state();
        if (before.channelType !== "dm") {
          // Already a channel, and listed as one. This read only decides
          // whether the attempt was the viewer's own.
          if (
            before.channelType !== "stream" ||
            before.details.name !== name ||
            !(await converted())
          )
            throw new AlreadyConverted();
          return;
        }
        const sign = async (
          by: Pick<RelayWriter, "sign">,
          template: EventTemplate,
        ) => {
          const signed = await by.sign(structuredClone(template), signal);
          signal.throwIfAborted();
          if (
            signed.pubkey !== viewer ||
            signed.kind !== template.kind ||
            signed.created_at !== template.created_at ||
            signed.content !== template.content ||
            JSON.stringify(signed.tags) !== JSON.stringify(template.tags) ||
            getEventHash(signed) !== signed.id ||
            !verifyEvent(signed)
          )
            throw new Error("Signer changed the channel details command.");
          return signed;
        };
        // The notice is signed first and never published on its own: the
        // relay stores it with the conversion, or refuses both.
        const notice = await sign(
          noticeSigner,
          conversionNoticeTemplate(id, name),
        );
        const signed = await sign(
          signer,
          directMessageConversionTemplate(id, name, notice),
        );
        try {
          await signer.publish(signed, signal);
          const after = await state();
          if (after.channelType !== "stream" || after.details.name !== name)
            throw new Error(uncertain);
        } catch (error) {
          if (error instanceof Error && error.name === "AbortError")
            throw error;
          if (error instanceof PublishRejected) {
            // Refused because another member converted it first: say so.
            const now = await state().catch(() => undefined);
            if (!now || now.channelType === "dm") throw error;
            throw new AlreadyConverted(error.reason);
          }
          throw new Error(
            "The conversion may have gone through. Convert again to check.",
            { cause: error },
          );
        }
      },
      caller,
    );
  }
  // Only a found proof is remembered. A read still running belongs to the
  // caller that asked, so cancelling it never hands the next caller a
  // cancelled answer; a failed read or a conversion not found is asked again.
  const proofs = new Map<string, ConversionProof>();
  let proofEpoch = 0;
  function conversionProof(
    channelId: string,
    notice: string,
    caller?: AbortSignal,
  ) {
    const id = lifecycleChannelId(channelId);
    const key = `${id}:${notice}`;
    const known = proofs.get(key);
    if (known) return Promise.resolve(known);
    const proving = reader;
    if (!proving || !/^[0-9a-f]{64}$/.test(notice))
      return Promise.resolve(undefined);
    return owned(
      id,
      async (signal) => {
        const events = await proving.read(
          [
            {
              kinds: [9002],
              "#e": [notice],
              "#h": [id],
              limit: 5,
              consistency: "strong" as const,
            },
          ],
          { signal, fresh: true },
        );
        for (const event of events) {
          const name = event.tags.find(([key]) => key === "name")?.[1];
          if (
            !name ||
            !convertsDirectMessage(event) ||
            !event.tags.some(([key, value]) => key === "h" && value === id)
          )
            continue;
          try {
            // The conversion's signer wrote the message it carries.
            if (embeddedConversionNotice(event, event.pubkey).id === notice) {
              const proof = { by: event.pubkey, name };
              proofs.set(key, proof);
              return proof;
            }
          } catch {}
        }
        return undefined;
      },
      caller,
    );
  }
  const capability: ChannelDetailsCapability = Object.freeze({
    available: !!reader && !!writer,
    ...(reader
      ? {
          conversionProof,
          conversionProofEpoch: () => proofEpoch,
          async listConverted(id: string, caller?: AbortSignal) {
            await owned(id, (signal) => current(id, signal), caller);
          },
        }
      : {}),
    ...(directMessageConversion && reader && writer && messages
      ? { convertDirectMessage }
      : {}),
    localRename(id: string, name: string) {
      const rename = manualNames.get(id);
      return rename?.name === name ? rename.revision : undefined;
    },
    snapshot: (id: string) => attempts.get(id),
    summaryAccess,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    load(id: string, caller?: AbortSignal) {
      return owned(
        id,
        async (signal) => {
          const { details, metadata } = await retryRead(
            () => read(id, signal),
            signal,
          );
          acceptDiscovery([metadata]);
          signal.throwIfAborted();
          return details;
        },
        caller,
      );
    },
    check(id: string, caller?: AbortSignal) {
      return owned(
        id,
        async (signal) => {
          const attempt = attempts.get(id);
          if (attempt?.status !== "unconfirmed")
            throw new Error("No unconfirmed change to check.");
          const { details } = await confirm(id, attempt.draft, signal);
          if (attempts.get(id) !== attempt) return;
          attempts.delete(id);
          emit();
          return details;
        },
        caller,
      );
    },
    async save(
      base: ChannelDetails,
      edit: ChannelDetailsDraft,
      caller?: AbortSignal,
      active?: () => boolean,
      rename?: ChannelNames | "automatic",
    ) {
      const id = lifecycleChannelId(base.channelId);
      if (!writer || !reader)
        throw new Error("Channel editing is unavailable on this connection.");
      const automaticName = rename === "automatic";
      const manualRename = automaticName ? undefined : rename;
      const automaticSave = manualRename && automaticSaves.get(id);
      if (automaticSave) await automaticSave;
      caller?.throwIfAborted();
      if (attempts.has(id))
        throw new Error("Check the previous change before saving again.");
      const input = automaticName ? { ...base, name: edit.name } : edit;
      validateDetailsDraft(input);
      // Renaming a Solo chat records that its title is chosen, not automatic.
      const chosenName =
        soloLabels(base.labels) &&
        soloLabels(input.labels ?? base.labels) &&
        input.name !== base.name;
      if (chosenName && !labels) throw channelIdentityUnsupported();
      const draft = Object.freeze({
        ...input,
        ...(input.labels !== undefined
          ? {
              labels: [
                ...new Set([...input.labels, ...regionLabels(base.labels)]),
              ],
            }
          : {}),
        ...(chosenName && labels
          ? {
              labels: [
                ...new Set([
                  ...(input.labels ?? base.labels ?? []),
                  ...regionLabels(base.labels),
                  SOLO_NAMED_LABEL,
                ]),
              ],
            }
          : {}),
      });
      validateDetailsDraft(draft);
      if (
        !labels &&
        draft.labels !== undefined &&
        !sameLabels(draft.labels, base.labels ?? [])
      )
        throw channelIdentityUnsupported();
      let publicationStarted = false;
      let phase = "Could not verify current channel access";
      let releaseAutomatic!: () => void;
      if (automaticName)
        automaticSaves.set(
          id,
          new Promise((resolve) => {
            releaseAutomatic = resolve;
          }),
        );
      const saving: DetailsAttempt = Object.freeze({
        draft,
        status: "saving",
        ...(automaticName ? { automaticName: true } : {}),
      });
      attempts.set(id, saving);
      emit();
      try {
        await owned(
          id,
          async (signal) => {
            const authorize = async (
              version: string,
              allowAutomatic = false,
            ) => {
              const fresh = await read(id, signal);
              const { details } = fresh;
              if (!details.canEdit)
                throw new Error(
                  "You no longer have permission to edit this channel.",
                );
              const automatic = allowAutomatic && automaticRevisions.get(id);
              if (
                details.version !== version &&
                !(
                  automatic &&
                  automatic.before === version &&
                  automatic.after === details.version
                )
              )
                throw new Error(
                  "Channel details changed. Reload details before saving your edits.",
                );
              return fresh;
            };
            const { details: current, metadata } = await authorize(
              base.version,
              !!manualRename && chosenName,
            );
            if (
              current.version !== base.version &&
              matchesDetails(current, draft)
            )
              return;
            const template = detailsTemplate(id, draft, current);
            phase = "Could not sign the channel change";
            const signed = await writer.sign(structuredClone(template), signal);
            signal.throwIfAborted();
            if (
              signed.pubkey !== viewer ||
              signed.kind !== template.kind ||
              signed.created_at !== template.created_at ||
              signed.content !== template.content ||
              JSON.stringify(signed.tags) !== JSON.stringify(template.tags) ||
              getEventHash(signed) !== signed.id ||
              !verifyEvent(signed)
            )
              throw new Error("Signer changed the channel details command.");
            phase = "Could not recheck channel access after signing";
            await authorize(current.version);
            signal.throwIfAborted();
            if (active?.() === false)
              throw new DOMException("Channel edit cancelled", "AbortError");
            if (manualRename && chosenName)
              rememberManualName(manualRename, id, current.name, draft.name);
            publicationStarted = true;
            await writer.publish(signed, signal);
            const saved = await confirm(id, draft, signal);
            if (
              automaticName &&
              onlyAutomaticNameChanged(metadata, saved.metadata)
            ) {
              automaticRevisions.set(id, {
                before: base.version,
                after: saved.details.version,
              });
              // Keep recent automatic names available to editors that opened before them.
              if (automaticRevisions.size > 256) {
                const oldest = automaticRevisions.keys().next().value;
                if (oldest !== undefined) automaticRevisions.delete(oldest);
              }
            }
          },
          caller,
        );
        attempts.delete(id);
      } catch (error) {
        if (publicationStarted && !(error instanceof PublishRejected)) {
          if (!closed)
            attempts.set(
              id,
              Object.freeze({ ...saving, status: "unconfirmed" }),
            );
          throw new Error(uncertain);
        }
        if (publicationStarted && manualRename && chosenName)
          forgetManualName(id);
        attempts.delete(id);
        if (error instanceof Error && error.name === "AbortError") throw error;
        if (!publicationStarted)
          throw new Error(
            `${phase}: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          );
        throw error;
      } finally {
        if (automaticName) {
          automaticSaves.delete(id);
          releaseAutomatic();
        }
        emit();
      }
    },
  });
  const cancel = () => {
    for (const controller of controllers) controller.abort();
  };
  return {
    capability,
    /** The relay can answer again: unproven conversions are worth re-reading. */
    retryConversionProofs() {
      if (closed) return;
      proofEpoch++;
      emit();
    },
    cancel,
    // Cache clearing cannot prove that an already sent command failed.
    clear: cancel,
    dispose() {
      closed = true;
      cancel();
      attempts.clear();
      proofs.clear();
      unsubscribeNames?.();
      manualNames.clear();
      automaticRevisions.clear();
      listeners.clear();
    },
  };
}
