import { useEffect, useMemo, useState } from "react";
import type { ChannelMessage } from "../relay/contracts";
import type { RelaySession } from "../relay/session";
import { conversionClaims, conversionLine } from "./membership-rows";

const none: ReadonlyMap<string, string> = new Map();

/** The message to show as the channel's conversion line, once the stored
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
    by: ReadonlyMap<string, string>;
  }>();
  const details = session.channelDetails;
  useEffect(() => {
    const prove = details?.conversionProof;
    if (!key || !prove) return;
    const controller = new AbortController();
    void Promise.all(
      key.split(",").map(async (command) => {
        const by = await prove(channelId, command, controller.signal).catch(
          () => undefined,
        );
        return by ? ([command, by] as const) : undefined;
      }),
    ).then((found) => {
      if (!controller.signal.aborted)
        setProven({
          key: `${channelId}:${key}`,
          by: new Map(found.filter((entry) => entry !== undefined)),
        });
    });
    return () => controller.abort();
  }, [details, channelId, key]);
  return conversionLine(
    rows,
    proven?.key === `${channelId}:${key}` ? proven.by : none,
  );
}
