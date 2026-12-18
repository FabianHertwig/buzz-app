import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type {
  NewChatProps,
  ConversationExtensions,
} from "../conversation/contracts";
import type { RelayData } from "../relay/service";
import type { Navigation } from "../navigation/controller";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import { SoloDraft } from "./SoloDraft";

/** Binds the native editor to the caller's presentation and live connection. */
export function EmbeddedNewChat(
  props: NewChatProps & {
    relay: RelayData;
    navigation: Navigation;
    extensions: ConversationExtensions;
  },
) {
  return <EmbeddedNewChatVisit key={props.visit.entryId} {...props} />;
}

function EmbeddedNewChatVisit({
  visit,
  initialWorkspaceId,
  initialAgentPubkey,
  onCreated,
  relay,
  navigation,
  extensions,
}: NewChatProps & {
  relay: RelayData;
  navigation: Navigation;
  extensions: ConversationExtensions;
}) {
  const connection = useSyncExternalStore(
    relay.subscribe,
    relay.snapshot,
    relay.snapshot,
  );
  const state = useSyncExternalStore(
    navigation.subscribe,
    navigation.snapshot,
    navigation.snapshot,
  );
  const bound = visit.forSession(relay, connection);
  const [attempt, setAttempt] = useState(0);
  const [pending, setPending] = useState<typeof connection>();
  const [created, setCreated] = useState<{
    channelId: string;
    requestedWorkspaceId?: string;
    owner: typeof connection;
    visit: typeof bound;
  }>();
  const reported = useRef(new Set<string>());
  const notify = useToastNotification();
  const live = useCallback(() => {
    const now = relay.snapshot(),
      nav = navigation.snapshot();
    return (
      !bound.signal.aborted &&
      now.session === connection.session &&
      now.generation === connection.generation &&
      now.scope === connection.scope &&
      now.viewer === connection.viewer &&
      now.status === "ready" &&
      !now.cached &&
      !now.denied &&
      state.entry.id === visit.entryId &&
      nav.entry.id === visit.entryId &&
      !nav.ingress
    );
  }, [relay, navigation, bound, connection, state, visit.entryId]);
  useEffect(() => {
    if (!created) return;
    if (
      created.visit.signal.aborted ||
      created.visit.entryId !== visit.entryId ||
      created.owner.session !== connection.session ||
      created.owner.generation !== connection.generation ||
      created.owner.scope !== connection.scope ||
      created.owner.viewer !== connection.viewer
    ) {
      setCreated(undefined);
      return;
    }
    if (!live()) return;
    if (reported.current.has(created.channelId)) {
      setCreated(undefined);
      return;
    }
    reported.current.add(created.channelId);
    setCreated(undefined);
    onCreated({
      channelId: created.channelId,
      ...(created.requestedWorkspaceId
        ? { requestedWorkspaceId: created.requestedWorkspaceId }
        : {}),
    });
  }, [created, connection, visit.entryId, live, onCreated]);
  if (
    !connection.scope ||
    !connection.viewer ||
    connection.status !== "ready" ||
    connection.cached ||
    connection.denied ||
    bound.signal.aborted
  )
    return (
      <p role="status">
        New chat is unavailable while this community is connecting.
      </p>
    );
  return (
    <>
      <SoloDraft
        key={`${connection.generation}:${attempt}:${initialWorkspaceId ?? ""}:${initialAgentPubkey ?? ""}`}
        session={connection.session}
        scope={connection.scope}
        visit={bound}
        projectId={initialWorkspaceId}
        agent={attempt === 0 ? initialAgentPubkey : undefined}
        extensions={extensions}
        focusRequest={bound.focus === "preserve" ? 0 : bound.signal}
        canStart={live}
        holdAfterStart
        onStarted={() => {}}
        onAdmitted={(channelId, project, ready) => {
          setPending(connection);
          void ready.then(
            () => {
              const now = relay.snapshot();
              if (
                !bound.signal.aborted &&
                now.session === connection.session &&
                now.generation === connection.generation &&
                now.scope === connection.scope &&
                now.viewer === connection.viewer &&
                now.status === "ready" &&
                !now.cached &&
                !now.denied
              )
                setCreated({
                  channelId,
                  owner: connection,
                  visit: bound,
                  ...(project ? { requestedWorkspaceId: project } : {}),
                });
            },
            () => {},
          );
        }}
        onFailed={(_id, message, retry, abandon) => {
          notify(
            message,
            "error",
            retry
              ? {
                  label: "Retry restoring message",
                  onClick: () => void retry(),
                  timeout: Infinity,
                  onDismiss: abandon,
                }
              : undefined,
          );
          if (!retry && !bound.signal.aborted) {
            setPending(undefined);
            setAttempt((n) => n + 1);
          }
        }}
      />
      {pending?.session === connection.session &&
        pending.generation === connection.generation && (
          <p role="status">Starting chat…</p>
        )}
    </>
  );
}
