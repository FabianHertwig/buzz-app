import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { ChannelMessage } from "../relay/contracts";
import type { ConversionProof } from "../relay/channel-details";
import type { RelaySession } from "../relay/session";
import { conversionClaims, conversionLine } from "./membership-rows";

const none: ReadonlyMap<string, ConversionProof> = new Map();
const idle = () => () => {};

/** The message to show as the channel's conversion line, with the name its
 * command signed, once the stored
 * conversion command it names proves its author converted this channel.
 * Until then, and for any other tagged message, it is an ordinary message. */
export function useConversionLine(
  session: Pick<RelaySession, "channelDetails">,
  channelId: string,
  rows: readonly ChannelMessage[],
) {
  const claims = useMemo(() => conversionClaims(rows), [rows]);
  // Stable while the same commands are loaded, so scrolling asks nothing new.
  const key = claims.map(({ command }) => command).join(",");
  const [proven, setProven] = useState<{
    key: string;
    by: ReadonlyMap<string, ConversionProof>;
  }>();
  const details = session.channelDetails;
  // A proof that was missing or unreadable is asked for again when the relay
  // can answer; one that was found is remembered by the service.
  const epoch = useSyncExternalStore(
    details?.subscribe ?? idle,
    () => details?.conversionProofEpoch?.() ?? 0,
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new epoch asks again
  useEffect(() => {
    const prove = details?.conversionProof;
    if (!key || !prove) return;
    const controller = new AbortController();
    void Promise.all(
      key.split(",").map(async (command) => {
        const proof = await prove(channelId, command, controller.signal).catch(
          () => undefined,
        );
        return proof ? ([command, proof] as const) : undefined;
      }),
    ).then((found) => {
      if (!controller.signal.aborted)
        setProven({
          key: `${channelId}:${key}`,
          by: new Map(found.filter((entry) => entry !== undefined)),
        });
    });
    return () => controller.abort();
  }, [details, channelId, key, epoch]);
  const line = conversionLine(
    rows,
    proven?.key === `${channelId}:${key}` ? proven.by : none,
  );
  const id = line?.id;
  const name = line?.name;
  return useMemo(() => (id && name ? { id, name } : undefined), [id, name]);
}
