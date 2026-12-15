import { useMemo, useState, useSyncExternalStore } from "react";
import type { Root, RootContent } from "mdast";
import { parseGfm } from "../../features/markdown/parse-cache";
import { safeMessageUrl } from "../../features/relay/message-content";
import type { RelaySession } from "../../features/relay/session";
import { Button } from "../../shared/design-system/ui/Button";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import { useDocsUi } from "./ui";
import styles from "./WorkingDocs.module.css";

function hasExternalImages(
  markdown: string,
  isExternal: (url: string) => boolean,
) {
  if (!markdown.includes("![")) return false;
  const { tree, imageCount } = parseGfm(markdown);
  if (!imageCount) return false;
  const definitions = new Map<string, string>();
  const references = new Set<string>();
  const pending: (Root | RootContent)[] = [tree];
  const external = (value: string) => {
    const url = safeMessageUrl(value);
    return !!url && isExternal(url);
  };
  for (let node = pending.pop(); node; node = pending.pop()) {
    if (node.type === "image" && external(node.url)) return true;
    if (node.type === "imageReference") references.add(node.identifier);
    if (node.type === "definition" && !definitions.has(node.identifier))
      definitions.set(node.identifier, node.url);
    if ("children" in node)
      for (let index = node.children.length - 1; index >= 0; index--) {
        const child = node.children[index];
        if (child) pending.push(child);
      }
  }
  for (const reference of references) {
    const url = definitions.get(reference);
    if (url && external(url)) return true;
  }
  return false;
}

export function useDocImages({
  session,
  markdown,
  channel,
  active = true,
  initiallyShown = false,
}: {
  session: RelaySession;
  markdown: string;
  channel?: string | undefined;
  active?: boolean;
  initiallyShown?: boolean | undefined;
}) {
  const { imagePreference } = useDocsUi();
  const { loadExternal } = useSyncExternalStore(
    imagePreference.subscribe,
    imagePreference.snapshot,
  );
  const [shown, setShown] = useState(initiallyShown);
  // The Docs list keeps inactive views mounted to preserve their drafts.
  // A saved opt-in also supersedes any existing temporary reveal.
  const temporarilyShown = shown && active && !loadExternal;
  if (shown && !temporarilyShown) setShown(false);
  const resolve = useMemo(
    // The native cache uses the channel to evict images on access loss.
    () => (url: string) => session.media(url, undefined, channel ?? null),
    [session, channel],
  );
  const showNotice = useMemo(
    () =>
      !loadExternal &&
      hasExternalImages(markdown, (url) => resolve(url) === url),
    [loadExternal, markdown, resolve],
  );
  const hideDirect = !loadExternal && !temporarilyShown;
  const images = useMemo(
    () => ({
      // Resolving a URL does not fetch it. Relay assets return an authenticated
      // source and third-party HTTPS URLs pass through unchanged.
      session: { media: resolve },
      hideDirect,
    }),
    [hideDirect, resolve],
  );
  return {
    images,
    temporarilyShown,
    notice: showNotice
      ? { shown: temporarilyShown, onShow: () => setShown(true) }
      : undefined,
  };
}

export function DocImageNotice({
  shown,
  onShow,
}: {
  shown: boolean;
  onShow(): void;
}) {
  const { imagePreference, openImageSettings } = useDocsUi();
  const notify = useToastNotification();
  const allow = () => {
    if (imagePreference.snapshot().loadExternal) return;
    if (imagePreference.set(true)) {
      notify("Docs will now always show external images.", "success", {
        label: "Open settings",
        onClick: openImageSettings,
        reachableOverModal: true,
      });
    } else {
      notify("Couldn’t save your image preference. Try again.", "error");
    }
  };
  return (
    <div className={styles.imageNotice}>
      <span className="flex items-center self-stretch text-caption text-subtle">
        This doc includes images from other sites.
      </span>
      <Button
        variant="link"
        size="inline"
        onKeyDown={(event) => {
          if (event.key === "Enter" && event.repeat) event.preventDefault();
        }}
        onClick={(event) => {
          if (!shown) onShow();
          // A double-click on Show images should only reveal this doc.
          else if (event.detail <= 1) allow();
        }}
      >
        {shown ? "Always show images" : "Show images"}
      </Button>
    </div>
  );
}
