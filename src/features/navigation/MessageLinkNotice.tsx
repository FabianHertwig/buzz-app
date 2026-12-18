import { useSyncExternalStore } from "react";
import { Button } from "../../shared/design-system/ui/Button";
import { ToastNotice } from "../../shared/design-system/ui/Toast";
import type { LinkNotice, LinkNotices } from "./message-link-community";

const named = (names: readonly string[]) =>
  names.length <= 2
    ? names.join(" or ")
    : `${names.slice(0, 2).join(", ")} or another community you’ve joined`;

function copy(notice: LinkNotice) {
  const unheld =
    [
      notice.signIn.length &&
        `Sign in to ${named(notice.signIn)} again, then try the link again.`,
      notice.unheld.length &&
        `Open ${named(notice.unheld)}, then try the link again.`,
    ]
      .filter(Boolean)
      .join(" ") || undefined;
  if (notice.kind === "missing")
    return {
      title: "We couldn’t find this message in your communities",
    };
  if (notice.kind === "unchecked")
    return {
      title: "Couldn’t find this message",
      description: unheld ?? "Some of your communities couldn’t be checked.",
    };
  const [only] = notice.open;
  return {
    title:
      notice.open.length === 1 && only
        ? `This message is in ${only.name}`
        : "This message is in more than one community",
    description:
      unheld ??
      (notice.retry
        ? "Some of your communities couldn’t be checked."
        : undefined),
  };
}

/** Where a message link from another community can open, over the page the
 * person is on, which stays as it was. */
export function MessageLinkNotice({ notices }: { notices: LinkNotices }) {
  const notice = useSyncExternalStore(
    notices.subscribe,
    notices.snapshot,
    notices.snapshot,
  );
  if (!notice) return null;
  const { title, description } = copy(notice);
  return (
    <ToastNotice
      key={notice.id}
      title={title}
      {...(description && { description })}
      tone={notice.kind === "choose" ? "info" : "warning"}
      timeout={notice.kind === "missing" ? 8000 : 0}
      onDismiss={() => notices.clear(notice.id)}
      // A choice or Retry stays reachable from a dialog open beneath it.
      reachableOverModal={notice.open.length > 0 || !!notice.retry}
    >
      {notice.open.map((community) => (
        <Button key={community.name} size="sm" onClick={community.open}>
          Open in {community.name}
        </Button>
      ))}
      {notice.retry && (
        <Button size="sm" variant="quiet" onClick={notice.retry}>
          Try again
        </Button>
      )}
    </ToastNotice>
  );
}
