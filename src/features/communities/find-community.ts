import { isTransientFailure } from "../relay/errors";
import { nativeRelayRequest, relaySelf } from "../relay/native";
import { communityIcon } from "./community-icon";
import { assertRelayAllowed } from "./destination";
import { joinPolicy, type JoinPolicy } from "./join-policy";

/** Public relay metadata available before admission; no owner or member count. */
export type FoundCommunity = {
  /** Canonical secure origin. */
  url: string;
  host: string;
  name?: string | undefined;
  icon?: string | undefined;
  /** The relay deployment's key (NIP-11 `self`), when it is well-formed. */
  self?: string | undefined;
  policy: JoinPolicy | null;
};

export type FindFailure =
  | "unreachable"
  | "not-buzz"
  | "no-community"
  | "unexpected"
  | "blocked";

/**
 * `failure` picks the user-facing copy. `detail` says which read went wrong,
 * for support: no keys or tokens, since both reads are unauthenticated. `cause`
 * keeps the native error when there was one.
 */
export class FindCommunityError extends Error {
  constructor(
    readonly failure: FindFailure,
    readonly detail?: string,
    cause?: unknown,
  ) {
    super(failure, cause === undefined ? undefined : { cause });
  }
}

/** One bounded line naming why a lookup failed, whatever the error. */
export function failureDetail(error: unknown): string {
  if (error instanceof FindCommunityError && error.detail) return error.detail;
  return `Lookup failed: ${describe(error)}`;
}

/** Native commands reject with a plain string; browsers with an `Error`. */
function describe(error: unknown) {
  const text =
    error instanceof Error
      ? `${error.name}: ${error.message}`
      : typeof error === "string"
        ? error
        : typeof error;
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

export type RelayFetch = (
  origin: string,
  path: string,
  signal: AbortSignal,
) => Promise<Response>;

/** Unauthenticated `relay_http` GETs: the reads the host allows before a key exists. */
export const nativeRelayFetch: RelayFetch = (origin, path, signal) =>
  nativeRelayRequest(origin, path, undefined, signal);

const BUZZ_SOFTWARE = "https://github.com/block/buzz";

/**
 * NIP-11 and the join policy in parallel; the NIP-11 verdict is reported first.
 * A policy 404 means "none" only once NIP-11 has confirmed a Buzz relay; any
 * other non-answer is retryable rather than a silent waiver of consent.
 */
export async function findCommunity(
  url: string,
  request: RelayFetch,
  signal: AbortSignal,
): Promise<FoundCommunity> {
  // Refused before any request, so it is never mistaken for a network failure.
  try {
    assertRelayAllowed(url);
  } catch {
    throw new FindCommunityError("blocked");
  }
  // The native request bounds the wait (10 s connect, 30 s total); IPC cannot
  // end it sooner.
  const get = (path: string) =>
    request(url, path, signal).catch((error: unknown) => {
      if (signal.aborted) throw error;
      // Native rejects with its transport text; fetch with a network
      // TypeError. Anything else failed here, before the relay was asked.
      throw new FindCommunityError(
        typeof error === "string" || isTransientFailure(error)
          ? "unreachable"
          : "unexpected",
        `GET ${path} did not complete: ${describe(error)}`,
        error,
      );
    });
  const discovery = get("/");
  const policy = get("/api/join-policy");
  policy.catch(() => {});
  const info = await relayInfo(await discovery);
  return {
    url,
    host: new URL(url).host,
    name: typeof info.name === "string" ? info.name : undefined,
    icon: communityIcon(info.icon),
    self: relaySelf(info),
    policy: await policyAnswer(await policy),
  };
}

async function policyAnswer(response: Response) {
  const read = "GET /api/join-policy";
  if (response.status === 404) return null;
  if (!response.ok)
    throw new FindCommunityError(
      "unreachable",
      `${read} returned HTTP ${response.status}`,
    );
  const body: unknown = await response.json().catch(() => undefined);
  if (body === undefined)
    throw new FindCommunityError("unreachable", `${read} returned non-JSON`);
  try {
    if (!body || typeof body !== "object" || Array.isArray(body))
      throw new Error();
    return joinPolicy(body as Record<string, unknown>);
  } catch {
    throw new FindCommunityError(
      "unreachable",
      `${read} returned an unexpected shape`,
    );
  }
}

/** buzz-relay's NIP-11 answer for a host it maps to no community. */
const NO_COMMUNITY = "relay: no community is configured for this host";

async function relayInfo(response: Response) {
  const read = "GET /";
  if (response.status >= 500)
    throw new FindCommunityError(
      "unreachable",
      `${read} returned HTTP ${response.status}`,
    );
  if (
    response.status === 404 &&
    (await response.text().catch(() => "")) === NO_COMMUNITY
  )
    throw new FindCommunityError("no-community", `${read} returned HTTP 404`);
  if (!response.ok)
    throw new FindCommunityError(
      "not-buzz",
      `${read} returned HTTP ${response.status}`,
    );
  const body: unknown = await response.json().catch(() => undefined);
  if (body === undefined)
    throw new FindCommunityError("not-buzz", `${read} returned non-JSON`);
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw new FindCommunityError(
      "not-buzz",
      `${read} returned an unexpected shape`,
    );
  const info = body as Record<string, unknown>;
  // buzz-relay nip11.rs hard-codes both; either identifies the software.
  if (
    info.name !== "Buzz Relay" &&
    !(
      typeof info.software === "string" &&
      info.software.startsWith(BUZZ_SOFTWARE)
    )
  )
    throw new FindCommunityError(
      "not-buzz",
      `${read} did not identify Buzz software`,
    );
  return info;
}
