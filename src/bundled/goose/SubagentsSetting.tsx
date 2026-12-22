import { useState } from "react";
import { Button } from "../../shared/design-system/ui/Button";
import { SwitchPreferenceRow } from "../../shared/design-system/ui/SwitchPreferenceRow";
import { ToastNotice } from "../../shared/design-system/ui/Toast";
import {
  setGooseSubagentsPreference,
  useGooseSubagentsPreference,
} from "./subagents-preference";

export function SubagentsSetting({ active }: { active: boolean }) {
  const gooseSubagents = useGooseSubagentsPreference();
  const [subagentsError, setSubagentsError] = useState<string | null>(null);
  const changeGooseSubagents = (enabled: boolean) =>
    setSubagentsError(setGooseSubagentsPreference(enabled));
  return (
    <>
      <SwitchPreferenceRow
        label="Allow Goose subagents"
        description="Let Goose agents delegate tasks to subagents on this device. While on, other apps that can read Goose’s session files could act as the agent during its turns. Protected agents never use subagents; changing this takes effect after any running or queued work finishes."
        checked={gooseSubagents}
        onCheckedChange={changeGooseSubagents}
      />
      {active && subagentsError && (
        <ToastNotice
          title="Goose subagents setting wasn’t saved"
          description={subagentsError}
        >
          <Button
            type="button"
            size="sm"
            onClick={() => changeGooseSubagents(gooseSubagents)}
          >
            Retry saving Goose subagents
          </Button>
        </ToastNotice>
      )}
    </>
  );
}
