import { useLayoutEffect, useRef } from "react";
import type {
  TeamHubActor,
  TeamHubRoom,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { type OpenPanelTabInput } from "./room-connectivity";
import { readPanelTabState } from "./task-sidebar/panel-tab-store";
import {
  panelTabKey,
  type PanelTabScope,
} from "./task-sidebar/panel-tab-types";

export function useSyncAgentInfoPanelTitle({
  agentProfileActor,
  directAgent,
  directPeer,
  openPanelTab,
  scope,
}: {
  agentProfileActor: TeamHubActor | undefined;
  directAgent: TeamHubTenantAgent | undefined;
  directPeer: TeamHubRoom["direct_peer"];
  openPanelTab: (input: OpenPanelTabInput) => void;
  scope: PanelTabScope;
}) {
  useLayoutEffect(() => {
    if (!agentProfileActor) return;
    openPanelTab({
      kind: "agentInfo",
      actorId: agentProfileActor.id,
      title: agentProfileActor.display_name,
    });
  }, [agentProfileActor, openPanelTab]);
  const agentInfoActorId = useRef<string | undefined>(undefined);
  const agentInfoTitle = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    const agent =
      directAgent?.actor ??
      (directPeer?.kind === "agent" ? directPeer : undefined);
    if (!agent) return;
    const title = agent.display_name;
    if (
      agentInfoActorId.current === agent.id &&
      agentInfoTitle.current === title
    ) {
      return;
    }
    if (!agentInfoActorId.current) {
      agentInfoActorId.current = agent.id;
      agentInfoTitle.current = title;
      return;
    }
    if (agentInfoActorId.current === agent.id) {
      agentInfoActorId.current = agent.id;
      agentInfoTitle.current = title;
      const tabId = panelTabKey("agentInfo", { actorId: agent.id });
      if (readPanelTabState(scope).tabs[tabId]) {
        openPanelTab({
          kind: "agentInfo",
          actorId: agent.id,
          preserveAgentInfoActivity: true,
          title,
        });
      }
      return;
    }
    agentInfoActorId.current = agent.id;
    agentInfoTitle.current = title;
    openPanelTab({
      kind: "agentInfo",
      actorId: agent.id,
      preserveAgentInfoActivity: true,
      title,
    });
  }, [directAgent, directPeer, openPanelTab, scope]);
}
