import type { Navigation, OpenResult } from "../features/navigation/controller";

/**
 * Settings → Plugins for a plugin's install request. `leave` closes only the
 * visit this opening added, and only while it is still the one shown: Settings
 * the person already had open, or moved within during the review, stays.
 */
export function openPluginsForRequest(
  navigation: Navigation,
): Promise<OpenResult & { leave?: () => void }> {
  const from = navigation.snapshot().entry;
  const opening = navigation.open({
    version: 1,
    kind: "settings",
    section: "plugins",
  });
  const { entry: visit, attempt } = navigation.snapshot();
  // Back then Forward shows the same entry again, but as a new attempt.
  const leave =
    from.target.kind !== "settings" && visit.target.kind === "settings"
      ? () => {
          const shown = navigation.snapshot();
          if (shown.entry.id === visit.id && shown.attempt.id === attempt.id)
            navigation.dismiss([visit.id], from.target);
        }
      : undefined;
  return opening.then((result) =>
    leave && result.status === "opened" ? { ...result, leave } : result,
  );
}
