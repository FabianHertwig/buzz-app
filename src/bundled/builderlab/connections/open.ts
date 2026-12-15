import { invoke, isTauri } from "@tauri-apps/api/core";
import { connectionsPage } from "./status";

/** Opens the account's connections page, or one connection's sign-in there,
 * outside Buzz. */
export async function openConnectionsPage(apiRoot: string, name?: string) {
  const url = connectionsPage(apiRoot, name);
  // `noopener` makes `window.open` return null even when the tab opens.
  if (isTauri()) await invoke("plugin:opener|open_url", { url });
  else window.open(url, "_blank", "noopener,noreferrer");
}
