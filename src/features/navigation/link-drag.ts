import { safeLinkUrl } from "../relay/message-content";
import { entityHref } from "../repos/routes";
import { parseBuzzLink } from "./buzz-links";

const buzzLinkType = "application/x-buzz-link";

export function writeLinkDrag(data: DataTransfer, link: string) {
  data.effectAllowed = "copyLink";
  data.setData(buzzLinkType, link);
  data.setData("text/uri-list", link);
  data.setData("text/plain", link);
}

export function carriesLinkDrag(data: DataTransfer) {
  return (
    !data.types.includes("Files") &&
    (data.types.includes(buzzLinkType) || data.types.includes("text/uri-list"))
  );
}

export function readLinkDrag(data: DataTransfer) {
  if (data.types.includes("Files")) return undefined;
  const link = (
    data.getData(buzzLinkType) ||
    data.getData("text/uri-list") ||
    data.getData("text/plain")
  ).trim();
  return canonicalDroppedLink(link);
}

export function canonicalDroppedLink(link: string) {
  if (/[\s\p{Cc}\p{Cf}]/u.test(link)) return;
  if (/^https?:\/\//i.test(link)) return safeLinkUrl(link);
  const target = parseBuzzLink(link);
  if (target?.format === "entity") return entityHref(target.route);
  if (target?.format !== "legacy") return;
  const { channelId, messageId, threadRootId } = target;
  if (!messageId) return `buzz://channel/${channelId}`;
  return `buzz://message?channel=${channelId}&id=${messageId}${threadRootId ? `&thread=${threadRootId}` : ""}`;
}
