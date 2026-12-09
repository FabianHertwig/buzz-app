// Settings' real credential rows and status adapter. The page's test stands
// in for native IPC; nothing here is a native capture.
import { createRoot } from "react-dom/client";
import { useReducer, useState } from "react";
import { PluginCredentials } from "../../src/app/PluginCredentials";
import { savedCredentials } from "../../src/features/host/secrets";
import { Button } from "../../src/shared/design-system/ui/Button";
import "../../src/shared/styles/globals.css";

const query = new URLSearchParams(location.search);
// Settings before the native identity is ready shows no viewer.
const VIEWER = query.get("viewer") === "none" ? undefined : "a".repeat(64);
document.documentElement.dataset.colorMode =
  query.get("mode") === "dark" ? "dark" : "light";

/** Settings' rows for one plugin, which can be closed, reopened or remounted
 * as a user leaving and returning to its details would. */
function SettingsPanel() {
  const [shown, setShown] = useState(true);
  const [mount, remount] = useReducer((n: number) => n + 1, 0);
  return (
    <section aria-label="Settings" className="ui-card">
      <div style={{ display: "flex", gap: "var(--space-2)" }}>
        <Button size="sm" onClick={() => setShown((shown) => !shown)}>
          {shown ? "Close Settings" : "Open Settings"}
        </Button>
        <Button size="sm" onClick={remount}>
          Remount Settings
        </Button>
      </div>
      {shown && (
        <PluginCredentials
          key={mount}
          id="example.one"
          revision="rev"
          slots={[
            {
              id: "api",
              label: "API key",
              origins: ["https://api.example.test"],
              header: "Authorization",
              scheme: "Bearer",
            },
            {
              id: "other",
              label: "Other key",
              origins: ["https://api.example.test"],
              header: "Authorization",
              scheme: "Bearer",
            },
          ]}
          viewer={VIEWER}
          credentials={savedCredentials}
          onRevealed={() => {}}
        />
      )}
    </section>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <main
    style={{
      display: "grid",
      padding: "var(--space-panel-inset)",
      maxWidth: 640,
    }}
  >
    <SettingsPanel />
  </main>,
);
