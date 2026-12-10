import { useSyncExternalStore } from "react";
import {
  readView,
  subscribeView,
  viewRevision,
  writeView,
} from "../../shared/view-state";

const key = (agent: string) => `bestie-owner-setup.v1:${agent}`;

export function dismissOwnerSetup(scope: string, agent: string) {
  writeView(scope, key(agent), true);
}

export function ownerSetupDismissed(scope: string, agent: string) {
  return readView<unknown>(scope, key(agent), null) === true;
}

export function useOwnerSetupDismissed(scope: string, agent: string) {
  return useSyncExternalStore(
    (listener) => subscribeView(scope, listener, key(agent)),
    () => viewRevision(scope, key(agent)) === "true",
  );
}
