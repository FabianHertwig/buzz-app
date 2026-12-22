import { useSyncExternalStore } from "react";
import type { RelaySession } from "../relay/session";
import { ProfileLocalTime } from "./ProfileLocalTime";

/** Shared location and local time for full and hover profile headers. */
export function ProfileHeaderTime({
  session,
  pubkey,
  showZone = false,
}: {
  session: RelaySession;
  pubkey: string;
  showZone?: boolean;
}) {
  const timeZone = useSyncExternalStore(
    session.profiles.subscribe,
    () => session.profiles.snapshot().get(pubkey)?.tz,
  );
  return (
    <ProfileLocalTime
      inlineDetails={!showZone}
      timeZone={timeZone}
      className="text-body-sm text-secondary"
    />
  );
}
