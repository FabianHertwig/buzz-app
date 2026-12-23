import type { GroupChip, MentionRecipient } from "../messages/mention-draft";
import { groupChip } from "../messages/composer-document";
import {
  chipLabel,
  composerToken,
  type ComposerToken,
} from "../messages/composer-token";
import type { Contribution } from "../../plugins/contributions";
import { isBundledContribution } from "../../plugins/provenance";
import type {
  ComposerCompletion,
  ComposerObservation,
  CompletionContext,
  CompletionEdit,
  CompletionPending,
  CompletionQuery,
  CompletionResolution,
  CompletionResult,
  CompletionSuggestion,
} from "./contracts";
import { chosenWorkspace } from "./workspace-completion";

type MentionsEdit = Extract<CompletionEdit, { mentions: readonly unknown[] }>;
/** Host-internal edits, outside the plugin contract: a semantic or group
 * chip, or the saved team `mentions` are, which go in as one `@team` chip
 * notifying each, is accepted only from a provider a bundled plugin registered. */
export type HostCompletionEdit =
  | Exclude<CompletionEdit, MentionsEdit>
  | (MentionsEdit & Readonly<{ team?: string }>)
  | Readonly<{
      token: ComposerToken;
      text?: never;
      mention?: never;
      mentions?: never;
      pending?: never;
    }>
  | Readonly<{
      groupMention: GroupChip;
      token?: never;
      text?: never;
      mention?: never;
      mentions?: never;
      pending?: never;
    }>
  /** Host-only, as `CompletionEdit`'s pending is, with a bundled resolver. */
  | Readonly<{
      pending: HostCompletionPending;
      token?: never;
      text?: never;
      mention?: never;
      mentions?: never;
    }>;
/** A pending name's resolution, which a bundled provider may also settle as a
 * mentionable group's chip, as its rows may insert one (`groupMention`). */
export type HostCompletionResolution =
  | CompletionResolution
  | Readonly<{ continued: readonly HostCompletionPending[] }>
  | Readonly<{ group: GroupChip }>;
export type HostCompletionPending = Readonly<{
  name: string;
  resolve(signal: AbortSignal): Promise<HostCompletionResolution>;
  /** As `CompletionPending`'s. */
  quiet?: true | undefined;
}>;
export type HostCompletionSuggestion = Omit<CompletionSuggestion, "edit"> &
  Readonly<{
    edit: HostCompletionEdit;
    /** The heading the host shows above a run of rows; bundled providers only. */
    group?: string;
  }>;
export type HostCompletionResult = Omit<
  CompletionResult,
  "items" | "spacePending"
> &
  Readonly<{
    items: readonly HostCompletionSuggestion[];
    spacePending?: HostCompletionPending | undefined;
  }>;

/** A plugin's resolver, held to the contract: a group outcome, at any link of
 * its longer names, returns the name to prose. */
function contractResolve(
  resolve: HostCompletionPending["resolve"],
): CompletionPending["resolve"] {
  return async (signal) => {
    const outcome = await resolve(signal);
    if (!outcome || "group" in outcome) return null;
    if (!("continued" in outcome)) return outcome;
    return {
      continued: outcome.continued.map((next) => ({
        name: next.name,
        resolve: contractResolve(next.resolve),
      })),
    };
  };
}

export type CompletionMatch = Readonly<{
  provider: Contribution<ComposerCompletion>;
  query: CompletionQuery;
}>;
export function matchCompletion(
  providers: readonly Contribution<ComposerCompletion>[],
  observation: ComposerObservation,
  context: CompletionContext,
  resolved: readonly Readonly<{ start: number; end: number }>[] = [],
) {
  const order = (value: ComposerCompletion) =>
    Number.isFinite(value.order) ? (value.order ?? 0) : 0;
  const matches: CompletionMatch[] = [];
  for (const provider of [...providers].sort(
    (a, b) => order(a) - order(b) || a.key.localeCompare(b.key),
  )) {
    try {
      const query = provider.match(observation, context);
      // A later trigger owns the caret over a broad earlier query (e.g.
      // @Mary Jane :smile). Order/key resolve providers claiming the same start.
      // A trigger inside a resolved chip is not an open query.
      if (
        validQuery(query, observation) &&
        !resolved.some(
          (span) => span.start <= query.start && query.start < span.end,
        )
      )
        matches.push({
          provider,
          query: Object.freeze({
            start: query.start,
            end: query.end,
            query: query.query,
          }),
        });
    } catch {
      /* A broken optional matcher cannot break editing. */
    }
  }
  const owners = matches.filter(({ provider }) => provider.supplement !== true);
  const start = Math.max(...owners.map(({ query }) => query.start));
  const winner = owners.find(({ query }) => query.start === start);
  const sources = matches.filter(
    (match) =>
      match === winner ||
      (match.provider.supplement === true && match.query.start === start),
  );
  return (
    winner && {
      ...winner,
      sources,
      supplements: sources.filter((match) => match !== winner),
    }
  );
}
/** A provider's declared popup style, or undefined for the plain list. */
export function completionStyle(
  value: unknown,
): NonNullable<ComposerCompletion["style"]> | undefined {
  return value === "emoji" || value === "mention" || value === "channel"
    ? value
    : undefined;
}
const DEFAULT_END_KEYS: readonly string[] = Object.freeze([" "]);
/** A provider's declared end keys, keeping only Space and single punctuation
 * or symbol characters (one UTF-16 unit, as the composer types a terminator);
 * Space alone when it declares none. */
export function completionEndKeys(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return DEFAULT_END_KEYS;
  const keys = new Set<string>();
  for (const key of value as unknown[])
    if (
      typeof key === "string" &&
      /^[ \p{P}\p{S}]$/u.test(key) &&
      key.length === 1
    )
      keys.add(key);
  return Object.freeze([...keys]);
}
function validQuery(
  query: CompletionQuery | null,
  observation: ComposerObservation,
): query is CompletionQuery {
  return (
    !!query &&
    Number.isInteger(query.start) &&
    Number.isInteger(query.end) &&
    query.start >= 0 &&
    query.start < query.end &&
    query.end === observation.start &&
    observation.start === observation.end &&
    query.end <= observation.text.length &&
    typeof query.query === "string"
  );
}
/** Copy edit primitives so later provider mutation cannot retarget a displayed choice. */
export function completionResult(
  result: HostCompletionResult,
  provider?: Contribution<ComposerCompletion>,
): HostCompletionResult {
  const ids = new Set<string>();
  const items: HostCompletionSuggestion[] = [];
  const supplement = provider?.supplement === true;
  for (const item of (Array.isArray(result?.items) ? result.items : []).slice(
    0,
    50,
  )) {
    if (
      !item ||
      typeof item.id !== "string" ||
      !item.id ||
      ids.has(item.id) ||
      typeof item.label !== "string" ||
      !item.edit
    )
      continue;
    const edit = item.edit;
    const host = chosenWorkspace(edit) !== undefined;
    // Only a bundled provider names someone without notifying them; any
    // other provider's choice is a plain mention.
    const mentionEdit = ({ quiet, ...mention }: MentionRecipient) =>
      quiet === true && provider && isBundledContribution(provider)
        ? { ...mention, quiet }
        : mention;
    // Provenance is the registered entry, never an id, title or flag the
    // provider reports about itself.
    const token =
      "token" in edit && provider && isBundledContribution(provider)
        ? composerToken(edit.token)
        : undefined;
    const groupMention =
      "groupMention" in edit && provider && isBundledContribution(provider)
        ? groupChip(edit.groupMention)
        : undefined;
    if (host) {
      // Host-made and frozen: kept as is.
    } else if ("token" in edit) {
      if (!token) continue;
    } else if ("groupMention" in edit) {
      if (!groupMention) continue;
    } else if ("mentions" in edit) {
      if (
        !Array.isArray(edit.mentions) ||
        !edit.mentions.length ||
        edit.mentions.length > 32 ||
        edit.mentions.some(
          (person: MentionRecipient) =>
            !person ||
            typeof person.pubkey !== "string" ||
            !/^[0-9a-f]{64}$/.test(person.pubkey) ||
            typeof person.name !== "string" ||
            !person.name.trim(),
        )
      )
        continue;
    } else if ("mention" in edit) {
      if (
        !edit.mention ||
        typeof edit.mention.pubkey !== "string" ||
        !/^[0-9a-f]{64}$/.test(edit.mention.pubkey) ||
        typeof edit.mention.name !== "string" ||
        !edit.mention.name.trim()
      )
        continue;
    } else if (typeof edit.text !== "string" || !edit.text) continue;
    ids.add(item.id);
    items.push(
      Object.freeze({
        id: item.id,
        label: item.label,
        ...(typeof item.detail === "string" ? { detail: item.detail } : {}),
        preview: item.preview,
        ...(item.agent === true &&
        !supplement &&
        provider &&
        isBundledContribution(provider)
          ? { agent: true }
          : {}),
        ...(typeof item.group === "string" &&
        item.group &&
        !supplement &&
        provider &&
        isBundledContribution(provider)
          ? { group: item.group }
          : {}),
        ...(typeof item.disabled === "string"
          ? { disabled: item.disabled }
          : {}),
        ...(typeof item.canSelect === "function"
          ? { canSelect: item.canSelect }
          : {}),
        ...(typeof item.onSelect === "function" &&
        provider &&
        isBundledContribution(provider)
          ? { onSelect: item.onSelect }
          : {}),
        edit: host
          ? edit
          : Object.freeze(
              token
                ? { token }
                : groupMention
                  ? { groupMention: Object.freeze(groupMention) }
                  : "mentions" in edit && edit.mentions
                    ? {
                        mentions: Object.freeze(
                          edit.mentions.map((person: MentionRecipient) =>
                            Object.freeze({
                              pubkey: person.pubkey,
                              name: person.name,
                            }),
                          ),
                        ),
                        // A saved team's chip is the bundled picker's alone.
                        ...(chipLabel(edit.team) &&
                        provider &&
                        isBundledContribution(provider)
                          ? { team: edit.team }
                          : {}),
                      }
                    : "mention" in edit
                      ? { mention: Object.freeze(mentionEdit(edit.mention)) }
                      : { text: edit.text },
            ),
      }),
    );
  }
  return Object.freeze({
    items: Object.freeze(items),
    ...(typeof result.spaceId === "string" && ids.has(result.spaceId)
      ? { spaceId: result.spaceId }
      : {}),
    ...(supplement && result.holdAutoSelect === true
      ? { holdAutoSelect: true }
      : {}),
    ...(result.spacePending &&
    typeof result.spacePending.name === "string" &&
    result.spacePending.name &&
    typeof result.spacePending.resolve === "function"
      ? {
          spacePending: Object.freeze({
            name: result.spacePending.name,
            resolve:
              provider && isBundledContribution(provider)
                ? result.spacePending.resolve
                : contractResolve(result.spacePending.resolve),
            ...(result.spacePending.quiet === true &&
            !supplement &&
            provider &&
            isBundledContribution(provider)
              ? { quiet: true as const }
              : {}),
          }),
        }
      : {}),
    ...(typeof result.status === "string" ? { status: result.status } : {}),
    ...(typeof result.retry === "function" ? { retry: result.retry } : {}),
  });
}
/**
 * How long a pending mention waits for the evidence Space needed, counted
 * once per name: the provider bounds its own `CompletionPending.resolve` by
 * it (one membership read, one profile batch, one inventory read and one
 * directory page, each a single relay round trip with no typing debounce),
 * and the host holds each longer name a chip extends into to the same bound.
 * Expiry returns the name to prose. Bounds both the chip and a send that
 * waits on it.
 */
export const MENTION_RESOLVE_TIMEOUT_MS = 8000;
