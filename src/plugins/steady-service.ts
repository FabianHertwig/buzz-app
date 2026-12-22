import { symbols } from "@deepseek-ai/cordis";
import { useRef } from "react";

/** The service underneath the proxy each `reflect.get` wraps it in, so two
 * readers can tell they hold the same one. */
export function unwrapService<T>(service: T): T {
  let value = service;
  while (value && typeof value === "object") {
    const original = (value as { [symbols.original]?: T })[symbols.original];
    if (original === undefined) break;
    value = original;
  }
  return value;
}

/** Each `reflect.get` wraps the service in a new proxy. Keeps the first one
 * while the service underneath is the same, or everything reading it redraws
 * and every effect that depends on it runs again. */
export function useSteadyService<T>(service: T): T {
  const kept = useRef(service);
  if (
    kept.current !== service &&
    unwrapService(kept.current) !== unwrapService(service)
  )
    kept.current = service;
  return kept.current;
}
