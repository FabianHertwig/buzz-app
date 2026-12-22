import { invoke, isTauri } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { pubkeyOf, type AgentKey } from "../../features/agents/membership";

export type EnvNamesState =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | { readonly status: "loaded"; readonly names: readonly string[] }
  | { readonly status: "error" };

export const IDLE_ENV_NAMES: EnvNamesState = { status: "idle" };
const EMPTY_LOADED_ENV_NAMES: EnvNamesState = { status: "loaded", names: [] };
const noop = () => {};

/** Reads saved device-wide variable names from native when `enabled`,
 * dropping stale responses by request id, refreshing on `deviceEnvSaved`, and
 * exposing `retry` for failed reads. Without native (browser/test fixtures),
 * settles synchronously to an empty loaded list. */
export function useDeviceEnvNames(enabled: boolean) {
  const retryRef = useRef<() => void>(noop);
  const [state, setState] = useState<EnvNamesState>(() =>
    !enabled
      ? IDLE_ENV_NAMES
      : isTauri()
        ? { status: "loading" }
        : EMPTY_LOADED_ENV_NAMES,
  );
  useEffect(() => {
    if (!enabled) {
      retryRef.current = noop;
      setState(IDLE_ENV_NAMES);
      return;
    }
    if (!isTauri()) {
      retryRef.current = noop;
      setState(EMPTY_LOADED_ENV_NAMES);
      return;
    }
    let request = 0;
    const read = () => {
      const current = ++request;
      setState({ status: "loading" });
      void deviceEnvNames().then((names) => {
        if (current !== request) return;
        setState(
          names === undefined
            ? { status: "error" }
            : { status: "loaded", names },
        );
      });
    };
    retryRef.current = read;
    read();
    deviceEnvSaved.addEventListener("saved", read);
    return () => {
      request = -1;
      retryRef.current = noop;
      deviceEnvSaved.removeEventListener("saved", read);
    };
  }, [enabled]);
  const retry = useCallback(() => retryRef.current(), []);
  const effective = !enabled
    ? IDLE_ENV_NAMES
    : !isTauri()
      ? EMPTY_LOADED_ENV_NAMES
      : state.status === "idle"
        ? ({ status: "loading" } as const)
        : state;
  return { state: effective, retry };
}

async function envNames(
  agent: { agent: string } | Record<string, never>,
): Promise<readonly string[] | undefined> {
  if (!isTauri()) return [];
  try {
    const status = await invoke<{
      names: string[];
      unshared?: boolean;
    } | null>("agent_env_status", agent);
    if (status?.unshared) return [];
    return status?.names ?? [];
  } catch {
    return undefined;
  }
}

/** The names of the local agent's own environment variables, read fresh
 * from native; `undefined` when they can't be read. Only names are known
 * here: values stay native. Without native (tests, browsers) there are none. */
export const ownEnvNames = (pubkey: string) => envNames({ agent: pubkey });

/** The names of the device list's variables, as `ownEnvNames`. */
export const deviceEnvNames = () => envNames({});

/** Whether `names` holds `name`, ignoring case on Windows as native does. */
export const hasName = (names: readonly string[], name: string) =>
  navigator.platform.startsWith("Win")
    ? names.some((other) => other.toUpperCase() === name.toUpperCase())
    : names.includes(name);

/** Fires after the device list is saved, so an agent page beneath Settings
 * can read its names again. */
export const deviceEnvSaved = new EventTarget();

/** Whether the local agent has environment variables of its own, as
 * `ownEnvNames` reads them. */
export async function hasOwnEnv(agent: AgentKey): Promise<boolean | undefined> {
  const names = await ownEnvNames(pubkeyOf(agent));
  return names && names.length > 0;
}

/** Agents whose saved list changed since their processes last restarted.
 * Lives as long as the window: a reload stops every agent's processes. */
export const awaitingRestart = new Set<string>();
