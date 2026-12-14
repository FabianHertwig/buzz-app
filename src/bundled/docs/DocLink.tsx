import { useCallback, useContext, useMemo, useSyncExternalStore } from "react";
import {
  LinkContentContext,
  LinkLabelContext,
  LinkSessionContext,
} from "../../features/conversation/LinkLabelContext";
import { splitPartition } from "../../features/relay/partition";
import { LinkLabel } from "../links/InlineLink";
import { parseDocLink } from "./links";
import type { DocsOwner } from "./WorkingDocsPage";

const noSubscribe = () => () => {};

export function DocLink({
  url,
  getWorkspace,
}: {
  url: string;
  getWorkspace: DocsOwner;
}) {
  const address = useMemo(() => parseDocLink(url), [url]);
  const session = useContext(LinkSessionContext);
  const label = useContext(LinkLabelContext);
  const content = useContext(LinkContentContext);
  const titles =
    address &&
    session &&
    !session.lifetimeSignal.aborted &&
    label === undefined &&
    content === undefined &&
    splitPartition(session.scope)?.communityOrigin === address.community
      ? getWorkspace(session).linkTitles
      : undefined;
  const subscribe = useCallback(
    (notify: () => void) =>
      titles && address ? titles.watch(address, notify) : noSubscribe(),
    [titles, address],
  );
  const snapshot = () => address && titles?.title(address);
  const title = useSyncExternalStore(subscribe, snapshot, snapshot);
  return <LinkLabel href={url} label={title ?? url} />;
}
