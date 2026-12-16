import { SettingsGroup } from "../shared/design-system/ui/SettingsGroup";
import { InlineHeader } from "../shared/design-system/ui/Header";
import { ToastNotice } from "../shared/design-system/ui/Toast";
import { useSyncExternalStore } from "react";
import type { UnreadIndicator } from "../features/notifications/indicator";
import { Button } from "../shared/design-system/ui/Button";
import { SwitchPreferenceRow } from "../shared/design-system/ui/SwitchPreferenceRow";
import { usePermissionCheck } from "./usePermissionCheck";

export function UnreadIndicatorSettings({
  indicator,
  active = true,
}: {
  indicator: UnreadIndicator;
  active?: boolean;
}) {
  const state = useSyncExternalStore(indicator.subscribe, indicator.snapshot);
  const [checking, checkPermission] = usePermissionCheck(indicator.refresh);
  if (!indicator.available) return null;
  return (
    <div className="space-y-3">
      <InlineHeader title="Dock unread badge" />
      <SettingsGroup>
        <SwitchPreferenceRow
          label="Show a dot for other unread messages"
          description="The badge counts Activity. This adds a dot for everything else."
          checked={state.unreadDot}
          onCheckedChange={indicator.setUnreadDot}
        />
      </SettingsGroup>
      <SettingsGroup layout="form">
        {state.permission === "unavailable" && (
          <p className="text-body-sm text-subtle">
            Dock badges require a bundled macOS app and aren’t available from
            the development server.
          </p>
        )}
        {state.permission !== "unavailable" && (
          <p role="status" className="text-body-sm text-muted">
            {state.requesting
              ? "Waiting for system permission…"
              : {
                  default:
                    "Allow notifications and badges to show the unread dot.",
                  setup: "Set up Dock badges to show the unread dot.",
                  enabled: "Buzz can show Dock badges.",
                  disabled: "Dock badges for Buzz are off in System Settings.",
                  denied: "Notifications for Buzz are off in System Settings.",
                }[state.permission]}
          </p>
        )}
        {state.permission !== "unavailable" && (
          <div className="flex flex-wrap gap-2">
            {(state.permission === "default" ||
              state.permission === "setup") && (
              <Button
                type="button"
                disabled={state.requesting}
                onClick={() => void indicator.request()}
              >
                {state.permission === "setup"
                  ? "Set up Dock badges"
                  : "Allow notifications and badges"}
              </Button>
            )}
            {(state.permission === "disabled" ||
              state.permission === "denied") && (
              <Button type="button" onClick={indicator.openSettings}>
                Open System Settings
              </Button>
            )}
            <Button
              type="button"
              disabled={state.requesting}
              loading={checking}
              onClick={checkPermission}
            >
              Check Dock permission
            </Button>
          </div>
        )}
      </SettingsGroup>
      {active && state.error && (
        <ToastNotice title="Dock badge unavailable" description={state.error} />
      )}
    </div>
  );
}
