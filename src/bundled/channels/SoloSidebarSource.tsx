import { useContext, useSyncExternalStore } from "react";
import { soloNavigationFor } from "../../features/channel-navigation/solo-navigation";
import { useSoloNavigation } from "../../features/channel-navigation/solo-navigation-react";
import {
  MessagesSidebarEnvironment,
  type MessagesSidebarState,
} from "./sidebar-environment";
import type { SidebarSectionSource } from "../../features/channel-navigation/sidebar-section-components";
import { SoloInventory } from "./SoloInventory";
import { SoloRegions, visibleSoloRegions } from "./SoloRegions";
import { SidebarCardOrder } from "./TeamSidebarSource";

function SoloSidebarContents(
  props: MessagesSidebarState & { regionKey: string; composing: boolean },
) {
  if (!props.composing || !props.workspaceComposition.sections.size)
    return (
      <SoloRegions
        session={props.session}
        regionKey={props.regionKey}
        scope={props.scope}
        navigator={props.navigator}
        target={props.target}
        sidebar={props.sidebar}
        pendingClick={props.workspaceComposition.pendingChatClick}
      />
    );
  return (
    <SoloInventory
      session={props.session}
      scope={props.scope}
      navigator={props.navigator}
      target={props.target}
      chatIcons={props.chatIcons}
      chatMenus={props.chatMenus}
      sidebarRows={props.sidebarRows}
      workspaceComposition={props.workspaceComposition}
      renderContents={(_ordinary, _header, pendingClick, composeOrdinary) => (
        <SoloRegions
          session={props.session}
          regionKey={props.regionKey}
          scope={props.scope}
          navigator={props.navigator}
          target={props.target}
          sidebar={props.sidebar}
          composeOrdinary={composeOrdinary}
          pendingClick={pendingClick}
        />
      )}
    />
  );
}
export const soloSidebarSource: SidebarSectionSource = {
  version: 2,
  id: "solo",
  context: "buzz.channels/messages",
  scope: "solo",
  component: function SoloSidebarSource({ render }) {
    const environment = useContext(MessagesSidebarEnvironment);
    if (!environment)
      throw new Error("Solo navigation requires its Messages context");
    const order = useContext(SidebarCardOrder);
    const snapshot = useSoloNavigation(environment.session);
    const service = soloNavigationFor(environment.session);
    useSyncExternalStore(
      service?.subscribeCards ?? (() => () => {}),
      () =>
        snapshot.regions
          .map((region) =>
            service?.hostedCardKey(region.source?.identity) ? "1" : "0",
          )
          .join(""),
      () => "",
    );
    const regions = visibleSoloRegions(
      snapshot.regions,
      environment.sidebar.contributionOrder,
      (identity) => !!service?.hostedCardKey(identity),
    );
    const primary = visibleSoloRegions(
      snapshot.regions,
      environment.sidebar.soloRegionOrder ??
        environment.sidebar.contributionOrder,
      (identity) => !!service?.hostedCardKey(identity),
    ).find((region) => region.source);
    return render(
      regions.map((region, index) => {
        const key = `solo-region:${region.key}`;
        return {
          id: key,
          title: region.title,
          defaultPosition: order?.position(key) ?? index,
          element: (
            <SoloSidebarContents
              {...environment}
              regionKey={region.key}
              composing={
                region === primary && !!region.source?.composeWorkspaces
              }
            />
          ),
        };
      }),
    );
  },
};
