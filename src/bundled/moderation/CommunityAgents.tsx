import { useCallback, useEffect, useRef, useState } from "react";
import {
  readCommunityAgents,
  type CommunityAgentPage,
  type CommunityAgentResult,
} from "../../features/communities/agent-directory";
import { publicKeyLabels } from "../../shared/identity/public-key";
import { RobotIcon } from "../../shared/design-system/icons/index";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { Button } from "../../shared/design-system/ui/Button";
import { EmptyState } from "../../shared/design-system/ui/EmptyState";
import { LoadingRegion } from "../../shared/design-system/ui/LoadingRegion";
import styles from "./CommunityAdmin.module.css";

type State =
  | CommunityAgentResult
  | { kind: "loading"; page?: CommunityAgentPage }
  | { kind: "error" };

export function CommunityAgents({
  community,
  viewer,
  name,
  checkingAccess,
}: {
  community: string;
  viewer: string;
  name(pubkey: string): string;
  checkingAccess: boolean;
}) {
  const [state, setState] = useState<State>({ kind: "loading" });
  const refresh = useRef<HTMLButtonElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  // When a refusal or error removes the controls, return focus to the panel
  // only if the user has not already moved elsewhere.
  const actions = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    return () => {
      if (node.contains(document.activeElement))
        node.closest<HTMLElement>('[role="tabpanel"]')?.focus();
    };
  }, []);
  const request = useRef<AbortController>(undefined);
  const load = useCallback(
    (previous?: CommunityAgentPage) => {
      request.current?.abort();
      const controller = new AbortController();
      request.current = controller;
      setState((current) =>
        current.kind === "ready"
          ? { kind: "loading", page: current.page }
          : { kind: "loading" },
      );
      void readCommunityAgents(
        community,
        viewer,
        controller.signal,
        previous?.next_cursor ?? undefined,
      ).then(
        (result) => {
          if (controller.signal.aborted) return;
          if (
            result.kind === "ready" &&
            !result.page.next_cursor &&
            more.current &&
            document.activeElement === more.current
          )
            refresh.current?.focus();
          if (result.kind === "ready" && previous) {
            setState({
              kind: "ready",
              page: {
                agents: [...previous.agents, ...result.page.agents],
                next_cursor: result.page.next_cursor,
              },
            });
          } else setState(result);
        },
        () => {
          if (!controller.signal.aborted) setState({ kind: "error" });
        },
      );
    },
    [community, viewer],
  );
  // Members remounts on a session change and drops this panel on lost access.
  // Wait for a verified roster to start, then keep our pages across rechecks.
  useEffect(() => {
    if (!checkingAccess && !request.current) load();
  }, [checkingAccess, load]);
  useEffect(
    () => () => {
      request.current?.abort();
      request.current = undefined;
    },
    [],
  );

  if (checkingAccess)
    return (
      <p role="status" className="text-body-sm">
        Checking community access…
      </p>
    );

  const page = "page" in state ? state.page : undefined;
  const labels = publicKeyLabels(
    page?.agents.map((agent) => agent.pubkey) ?? [],
  );
  return (
    <LoadingRegion
      pending={state.kind === "loading"}
      label="Loading community agents…"
    >
      {state.kind === "unavailable" && (
        <EmptyState
          icon={<RobotIcon />}
          title="Agents are unavailable on this relay"
        />
      )}
      {state.kind === "denied" && (
        <p role="status" className="text-body-sm">
          You no longer have access to the community agent list.
        </p>
      )}
      {state.kind === "error" && (
        <div ref={actions} className="flex flex-col items-start gap-3">
          <p role="alert" className="m-0 text-body-sm">
            Could not load community agents.
          </p>
          <Button onClick={() => load()}>Retry</Button>
        </div>
      )}
      {page && (
        <div className="flex flex-col items-start gap-4">
          {!page.agents.length ? (
            <EmptyState icon={<RobotIcon />} title="No owner-linked agents" />
          ) : (
            <ul
              className={`${styles.members} w-full`}
              aria-label="Community agents"
            >
              {page.agents.map((agent) => {
                const label = labels.get(agent.pubkey) ?? agent.pubkey;
                return (
                  <li key={agent.pubkey} className={styles.member}>
                    <Avatar
                      alt=""
                      shape="squircle"
                      fallback={agent.display_name || label}
                      fallbackContent={<RobotIcon />}
                    />
                    <div className="min-w-0 flex-1">
                      <p
                        className="m-0 truncate text-body-sm"
                        title={agent.pubkey}
                      >
                        {agent.display_name
                          ? `${agent.display_name} · ${label}`
                          : label}
                      </p>
                      <p
                        className="m-0 truncate text-caption text-muted"
                        title={agent.owner_pubkey}
                      >
                        Owner: {name(agent.owner_pubkey)}
                      </p>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          <div ref={actions} className="flex gap-2">
            <Button
              ref={refresh}
              focusableWhenDisabled
              disabled={state.kind === "loading"}
              onClick={() => load()}
            >
              Refresh
            </Button>
            {page.next_cursor && (
              <Button
                ref={more}
                focusableWhenDisabled
                disabled={state.kind === "loading"}
                onClick={() => load(page)}
              >
                Show more
              </Button>
            )}
          </div>
        </div>
      )}
    </LoadingRegion>
  );
}
