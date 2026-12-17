import type { Navigation } from "../../features/navigation/controller";
import type { PageNavigation } from "../../features/navigation/service";
import {
  coversWorkspace,
  parseOpenTarget,
  type JsonValue,
  type NavigationScope,
  type OpenTarget,
} from "../../features/navigation/targets";

type ConversationTarget = Extract<OpenTarget, { kind: "conversation" }>;
export type BestieRoute = {
  channelId: string;
  messageId: string;
  threadRootId: string;
};
const channelPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/;
const detailPattern = /^[!-~]{1,4096}$/;
const hex = /^[0-9a-f]{64}$/;

export function bestieRoute(
  value: JsonValue | undefined,
): BestieRoute | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const route = value as Readonly<Record<string, JsonValue>>;
  if (
    Object.keys(route).length !== 3 ||
    typeof route.channelId !== "string" ||
    !channelPattern.test(route.channelId) ||
    typeof route.messageId !== "string" ||
    !hex.test(route.messageId) ||
    typeof route.threadRootId !== "string" ||
    !hex.test(route.threadRootId)
  )
    return;
  return {
    channelId: route.channelId,
    messageId: route.messageId,
    threadRootId: route.threadRootId,
  };
}

/** The thread with root `inline` read over the conversation's composer,
 * opened at the reply `inlineMessage` when its address named one. */
export type BestieInlineRoute = {
  channelId: string;
  inline: string;
  inlineMessage?: string;
};

export function bestieInlineRoute(
  value: JsonValue | undefined,
): BestieInlineRoute | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const route = value as Readonly<Record<string, JsonValue>>;
  if (
    Object.keys(route).some(
      (key) => !["channelId", "inline", "inlineMessage"].includes(key),
    ) ||
    typeof route.channelId !== "string" ||
    !channelPattern.test(route.channelId) ||
    typeof route.inline !== "string" ||
    !hex.test(route.inline) ||
    (route.inlineMessage !== undefined &&
      (typeof route.inlineMessage !== "string" ||
        !hex.test(route.inlineMessage)))
  )
    return;
  return {
    channelId: route.channelId,
    inline: route.inline,
    ...(typeof route.inlineMessage === "string" && {
      inlineMessage: route.inlineMessage,
    }),
  };
}

export type BestieDetailRoute = {
  channelId: string;
  detail: string;
  rootId?: string;
};

/** Read-only panel address; the panel registry still decides what can open. */
export function bestieDetailRoute(
  value: JsonValue | undefined,
): BestieDetailRoute | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const route = value as Readonly<Record<string, JsonValue>>;
  if (
    Object.keys(route).some(
      (key) => !["channelId", "detail", "rootId"].includes(key),
    ) ||
    typeof route.channelId !== "string" ||
    !channelPattern.test(route.channelId) ||
    typeof route.detail !== "string" ||
    !detailPattern.test(route.detail) ||
    (route.rootId !== undefined &&
      (typeof route.rootId !== "string" || !hex.test(route.rootId)))
  )
    return;
  return {
    channelId: route.channelId,
    detail: route.detail,
    ...(typeof route.rootId === "string" && { rootId: route.rootId }),
  };
}

function parseConversationTarget(
  input: ConversationTarget,
): ConversationTarget | undefined {
  try {
    const parsed = parseOpenTarget(input);
    return parsed.kind === "conversation" ? parsed : undefined;
  } catch {
    return;
  }
}

/** Validate a bare Direct message destination through shared navigation parsing. */
export function bestieDirectMessageTarget(
  channelId: string,
  scope: NavigationScope,
): ConversationTarget | undefined {
  return parseConversationTarget({
    version: 1,
    kind: "conversation",
    scope,
    channelId,
  });
}

/** Translate persisted Bestie view addresses to the shared conversation owner. */
export function bestieConversationTarget(
  params: JsonValue | undefined,
  scope: NavigationScope,
): ConversationTarget | undefined {
  const thread = bestieRoute(params);
  const inline = bestieInlineRoute(params);
  const detail = bestieDetailRoute(params);
  const route = thread ?? inline ?? detail;
  if (!route) return;
  return parseConversationTarget({
    version: 1,
    kind: "conversation",
    scope,
    channelId: route.channelId,
    ...(thread && {
      messageId: thread.messageId,
      threadRootId: thread.threadRootId,
      messageLink: true,
    }),
    ...(inline && {
      inline: inline.inline,
      ...(inline.inlineMessage && { inlineMessage: inline.inlineMessage }),
    }),
    ...(detail && {
      detail: {
        target: detail.detail,
        ...(detail.rootId && { rootId: detail.rootId }),
      },
    }),
  });
}

/** Resolve a pending Bestie visit in place without dismissing a covering
 * Settings or Join dialog. After the visit settled on interactive UI (chooser
 * or retry), open the resolved DM only if this exact uncovered visit is active. */
export function resolveBestieNavigation(
  navigation: PageNavigation,
  navigator: Navigation,
  target: ConversationTarget,
) {
  if (navigation.signal.aborted) return;
  if (navigation.resolve(target)) return;
  const current = navigator.snapshot();
  if (
    current.entry.id === navigation.entryId &&
    current.status === "opened" &&
    !coversWorkspace(current.entry.target)
  ) {
    void navigator.open(target, { dismiss: true });
  }
}
