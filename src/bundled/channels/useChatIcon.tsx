import { useMemo, useSyncExternalStore } from "react";
import type {
  ChatIcon,
  ChatIconProps,
} from "../../features/conversation/service";
import type { ContributionReader } from "../../features/conversation/contracts";
import { ContributionBoundary } from "../../features/conversation/ContributionBoundary";
const none = () => () => {};
// Let a specialized icon (for example a pull request) delegate to the
// remaining providers instead of masking them on every unrelated row.
export function useChatIcon(
  reader?: ContributionReader<ChatIcon>,
  channels = false,
) {
  const snapshot = () => reader?.snapshot();
  const entries = useSyncExternalStore(
    reader?.subscribe ?? none,
    snapshot,
    snapshot,
  );
  return useMemo(() => {
    const icons = entries?.filter((entry) => !channels || entry.channels);
    if (!icons?.length) return;
    return function RowIcon(props: ChatIconProps) {
      return icons.reduceRight<ChatIconProps["fallback"]>((fallback, entry) => {
        const Icon = entry.component;
        return (
          <ContributionBoundary
            key={entry.key}
            resetIdentity={entry}
            fallback={fallback}
          >
            <Icon {...props} fallback={fallback} />
          </ContributionBoundary>
        );
      }, props.fallback);
    };
  }, [entries, channels]);
}
