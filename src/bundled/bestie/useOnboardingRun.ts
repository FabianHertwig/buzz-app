import { useCallback, useEffect, useState } from "react";
import type { OwnerOnboarding } from "../../features/agents/service";
import type { OnboardingCommand } from "./onboarding-command";

export type CommandSender = Readonly<{
  /** Signs and sends the command into the Solo, returning its event id. */
  send(command: OnboardingCommand): string;
  /** Sends the same signed event again. */
  retry(eventId: string): void;
  /** Why the event failed to send, once it has. */
  failure(eventId: string): string | undefined;
}>;

type Run = Readonly<{
  command: OnboardingCommand;
  base: number;
  id?: string;
  failed?: string;
  attempt: number;
}>;

const POLL_MS = 1_000;
const PATIENCE_MS = 30_000;

/** Runs one owner command at a time and holds the strip on it until the
 * provider's progress shows a newer revision. A send that fails, or progress
 * that never changes, shows an error whose Retry sends the same signed event
 * again; progress is never assumed. */
export function useOnboardingRun({
  progress,
  refresh,
  commands,
}: {
  progress: OwnerOnboarding | undefined;
  refresh(): Promise<OwnerOnboarding | undefined>;
  commands: CommandSender;
}) {
  const [run, setRun] = useState<Run>();
  const pending = !!run && !run.failed;

  const start = useCallback(
    (command: OnboardingCommand) => {
      if (run && !run.failed) return;
      const base = progress?.revision ?? 0;
      try {
        setRun({ command, base, id: commands.send(command), attempt: 0 });
      } catch (reason) {
        setRun({
          command,
          base,
          attempt: 0,
          failed:
            reason instanceof Error ? reason.message : "Couldn’t send that.",
        });
      }
    },
    [run, progress?.revision, commands],
  );

  const retry = useCallback(() => {
    if (!run?.failed) return;
    if (!run.id) {
      setRun(undefined);
      start(run.command);
      return;
    }
    try {
      commands.retry(run.id);
      const { failed: _failed, ...kept } = run;
      setRun({ ...kept, attempt: run.attempt + 1 });
    } catch (reason) {
      setRun({
        ...run,
        failed:
          reason instanceof Error ? reason.message : "Couldn’t send that.",
      });
    }
  }, [run, commands, start]);

  const id = run?.id;
  const base = run?.base;
  const attempt = run?.attempt;
  useEffect(() => {
    void attempt;
    if (!pending || base === undefined) return;
    let stopped = false;
    const deadline = Date.now() + PATIENCE_MS;
    const timer = setInterval(async () => {
      const failure = id ? commands.failure(id) : undefined;
      if (failure) {
        clearInterval(timer);
        if (!stopped) setRun((now) => now && { ...now, failed: failure });
        return;
      }
      const read = await refresh();
      if (stopped) return;
      if (read && read.revision > base) {
        clearInterval(timer);
        setRun(undefined);
      } else if (Date.now() >= deadline) {
        clearInterval(timer);
        setRun(
          (now) =>
            now && {
              ...now,
              failed: "Buzz hasn’t seen this take effect yet.",
            },
        );
      }
    }, POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [pending, id, base, attempt, commands, refresh]);

  return {
    pending,
    command: run?.command,
    error: run?.failed,
    start,
    retry,
    dismiss: () => setRun(undefined),
  };
}
