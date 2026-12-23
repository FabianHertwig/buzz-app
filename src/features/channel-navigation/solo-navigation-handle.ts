import type { SoloRegionHandle } from "./solo-navigation-contract";

/** Host-internal identity proving a `SoloRegionHandle` came from `registerSource`. */
export type SoloRegionHandleToken = Readonly<{
  pluginId: string;
  key: string;
  label: string;
  title: string;
  identity: object;
  composeWorkspaces: boolean;
}>;

const tokens = new WeakMap<SoloRegionHandle, SoloRegionHandleToken>();

export function registerSoloRegionHandleToken(
  handle: SoloRegionHandle,
  token: SoloRegionHandleToken,
) {
  tokens.set(handle, token);
}

export function soloRegionHandleToken(
  handle: unknown,
): SoloRegionHandleToken | undefined {
  return handle && typeof handle === "object"
    ? tokens.get(handle as SoloRegionHandle)
    : undefined;
}
