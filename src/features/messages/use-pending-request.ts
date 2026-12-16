import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { PageNavigation } from "../navigation/service";

const actions = ["pointerdown", "keydown"];

/** `request` until the user clicks or presses a key, so a request whose target
 * is still loading never takes focus from wherever they have moved it. */
export function usePendingRequest(request: number | undefined) {
  const [expired, setExpired] = useState<number>();
  useEffect(() => {
    if (!request) return;
    const expire = () => setExpired(request);
    for (const type of actions) document.addEventListener(type, expire, true);
    return () => {
      for (const type of actions)
        document.removeEventListener(type, expire, true);
    };
  }, [request]);
  return request === expired ? undefined : request;
}

/** Calls `request` once per composer-focused opening, when `ready`. An opening
 * the person interrupted by clicking or typing asks nothing: focus is theirs.
 * Opening the shown visit again asks again; a session rebinding does not. */
export function useOpeningFocus(
  navigation: PageNavigation | undefined,
  ready: boolean,
  request: () => void,
) {
  const opening =
    navigation?.focus === "composer" &&
    !navigation.interrupted &&
    !navigation.signal.aborted
      ? navigation.openingId
      : undefined;
  const latest = useRef(request);
  useLayoutEffect(() => {
    latest.current = request;
  });
  const asked = useRef<string>(undefined);
  useEffect(() => {
    if (!opening || !ready || asked.current === opening) return;
    asked.current = opening;
    latest.current();
  }, [opening, ready]);
}
