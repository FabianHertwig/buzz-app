import { useEffect, useState } from "react";
import type { PluginManager } from "../plugins/manager";

/** The sentence a plugin's delete confirmation adds when it still protects
 * agents, or "" when it protects none. */
export function protectionNotice(names: readonly string[]) {
  if (!names.length) return "";
  const last = names[names.length - 1];
  const list =
    names.length === 1 ? last : `${names.slice(0, -1).join(", ")} and ${last}`;
  return ` It protects ${list}. Deleting it removes their protection, so they run without security checks.`;
}

/** What plugin `id` protects while its delete confirmation is open, or
 * `undefined` until that is known, so the delete waits for the warning. */
export function useProtectionNotice(
  plugins: PluginManager,
  id: string,
  open: boolean,
) {
  const [notice, setNotice] = useState<string>();
  useEffect(() => {
    if (!open) return;
    let current = true;
    // Mocks without protection have nothing to name.
    (plugins.protects?.(id) ?? Promise.resolve([])).then(
      (names) => {
        if (current) setNotice(protectionNotice(names));
      },
      (reason) => {
        if (current)
          setNotice(
            ` Buzz couldn’t check which agents it protects: ${reason instanceof Error ? reason.message : String(reason)}`,
          );
      },
    );
    return () => {
      current = false;
      setNotice(undefined);
    };
  }, [plugins, id, open]);
  return notice;
}
