import { useSyncExternalStore } from "react";
import { Header } from "../../shared/design-system/ui/Header";
import { SettingsGroup } from "../../shared/design-system/ui/SettingsGroup";
import { SwitchPreferenceRow } from "../../shared/design-system/ui/SwitchPreferenceRow";
import type { ImagePreference } from "./image-preference";

export function DocsSettings({
  preference,
  active,
}: {
  preference: ImagePreference;
  active(): boolean;
}) {
  const { loadExternal, error } = useSyncExternalStore(
    preference.subscribe,
    preference.snapshot,
  );
  return (
    <section aria-label="Docs settings">
      <Header title="Docs" />
      <SettingsGroup>
        <SwitchPreferenceRow
          label="Load external images automatically"
          description="Load images hosted outside Buzz in all Docs."
          checked={loadExternal}
          onCheckedChange={(checked) => {
            if (active()) preference.set(checked);
          }}
          feedback={error && <span role="alert">{error}</span>}
        />
      </SettingsGroup>
    </section>
  );
}
