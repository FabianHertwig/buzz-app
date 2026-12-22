import { useSyncExternalStore } from "react";
import type { RelaySession } from "../relay/session";
import { ProfileLocalTime } from "./ProfileLocalTime";

/** Compact clock and relative offset for full and hover profile headers. */
export function ProfileHeaderTime({
  session,
  pubkey,
}: {
  session: RelaySession;
  pubkey: string;
}) {
  const timeZone = useSyncExternalStore(
    session.profiles.subscribe,
    () => session.profiles.snapshot().get(pubkey)?.tz,
  );
  return (
    <ProfileLocalTime
      inlineDetails
      timeZone={timeZone}
      className="text-body-sm text-secondary"
    />
  );
}
