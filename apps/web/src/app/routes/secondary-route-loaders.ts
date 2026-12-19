import type { QueryClient } from "@tanstack/react-query";
import type { ComponentType } from "react";

import { createCoreModuleRouteComponent } from "@/features/core-modules/route";
import { createExperimentalRouteComponent } from "@/features/labs/route";

import {
  teamHubIdentityQueryOptions,
  tenantRoomsQueryOptions,
} from "@/features/rooms/bootstrap-queries";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

export type SecondaryRouteKey =
  | "shared-room-history"
  | "shared-wiki-garden"
  | "shared-live-panel"
  | "remote-relay"
  | "oauth-complete"
  | "connect-computer"
  | "catch-up"
  | "step-out"
  | "hand-off"
  | "room-work"
  | "room-add-document"
  | "work-moves"
  | "who-manages"
  | "steer-run"
  | "work-items"
  | "work-item-pair"
  | "work-item-story"
  | "jump"
  | "who-is-speaking"
  | "hearing"
  | "who-is-awake"
  | "surprise-room"
  | "agent-can-do"
  | "connected-apps"
  | "routines"
  | "briefing"
  | "world-radio"
  | "studio"
  | "moments"
  | "ideas"
  | "goals"
  | "evolution-atlas"
  | "wrapped";

// Dashboard and its deep link must share a component identity. Recreating
// the gate when closing a detail route also discards a newly opened Peek.
const WorkDashboardRoute = createCoreModuleRouteComponent(
  "work-dashboard",
  async () => ({
    Component: (await import("@/features/work-items/work-items-page"))
      .WorkItemsPage,
  }),
);

export async function loadSecondaryRoute(
  key: SecondaryRouteKey,
): Promise<{ Component: ComponentType }> {
  switch (key) {
    case "shared-room-history":
      return {
        Component: (
          await import("@/features/rooms/sharing/shared-room-history-page")
        ).SharedRoomHistoryPage,
      };
    case "shared-wiki-garden":
      return {
        Component: (
          await import("@/features/wiki-garden-share/shared-wiki-garden-page")
        ).SharedWikiGardenPage,
      };
    case "shared-live-panel":
      return {
        Component: (
          await import("@/features/pinned-widgets/shared-live-panel-page")
        ).SharedLivePanelPage,
      };
    case "remote-relay":
      return {
        Component: (await import("@/features/remote-relay/remote-connect-page"))
          .RemoteConnectPage,
      };
    case "oauth-complete":
      return {
        Component: (await import("@/features/apps/oauth-complete-page"))
          .OAuthCompletePage,
      };
    case "connect-computer":
      return {
        Component: (
          await import("@/features/local-computer/connect-computer-page")
        ).ConnectComputerPage,
      };
    case "catch-up":
      return {
        Component: createCoreModuleRouteComponent("room-deck", async () => ({
          Component: (await import("@/features/rooms/catch-up-page"))
            .CatchUpPage,
        })),
      };
    case "step-out":
      return {
        Component: (await import("@/features/rooms/step-out-page")).StepOutPage,
      };
    case "hand-off":
      return {
        Component: (await import("@/features/rooms/hand-off-page")).HandOffPage,
      };
    case "room-work":
      return {
        Component: (await import("@/features/rooms/room-work-page"))
          .RoomWorkPage,
      };
    case "room-add-document":
      return {
        Component: (await import("@/features/rooms/room-add-document-page"))
          .RoomAddDocumentPage,
      };
    case "work-moves":
      return {
        Component: (await import("@/features/rooms/work-moves-page"))
          .WorkMovesPage,
      };
    case "who-manages":
      return {
        Component: (await import("@/features/rooms/who-manages-page"))
          .WhoManagesPage,
      };
    case "steer-run":
      return {
        Component: (await import("@/features/rooms/steer-run-page"))
          .SteerRunPage,
      };
    case "work-items":
      return {
        Component: WorkDashboardRoute,
      };
    case "work-item-pair":
      return {
        Component: createCoreModuleRouteComponent(
          "work-dashboard",
          async () => ({
            Component: (
              await import("@/features/work-items/work-item-pair-page")
            ).WorkItemPairPage,
          }),
        ),
      };
    case "work-item-story":
      return {
        Component: createCoreModuleRouteComponent(
          "work-dashboard",
          async () => ({
            Component: (
              await import("@/features/work-items/work-item-story-page")
            ).WorkItemStoryPage,
          }),
        ),
      };
    case "jump":
      return {
        Component: (await import("@/features/jump/jump-page")).JumpPage,
      };
    case "who-is-speaking":
      return {
        Component: createCoreModuleRouteComponent(
          "voice-transcription",
          async () => ({
            Component: (
              await import("@/features/rooms/voice-control/who-is-speaking-page")
            ).WhoIsSpeakingPage,
          }),
        ),
      };
    case "hearing":
      return {
        Component: createCoreModuleRouteComponent(
          "voice-transcription",
          async () => ({
            Component: (
              await import("@/features/rooms/voice-control/hearing-page")
            ).HearingPage,
          }),
        ),
      };
    case "who-is-awake":
      return {
        Component: createCoreModuleRouteComponent("room-deck", async () => ({
          Component: (await import("@/features/rooms/who-is-awake-page"))
            .WhoIsAwakePage,
        })),
      };
    case "surprise-room":
      return {
        Component: createCoreModuleRouteComponent("room-deck", async () => ({
          Component: (await import("@/features/rooms/surprise-room-page"))
            .SurpriseRoomPage,
        })),
      };
    case "agent-can-do":
      return {
        Component: (await import("@/features/rooms/members/agent-can-do-page"))
          .AgentCanDoPage,
      };
    case "connected-apps":
      return {
        Component: createCoreModuleRouteComponent(
          "external-connectors",
          async () => ({
            Component: (await import("@/features/apps/connected-apps-page"))
              .ConnectedAppsPage,
          }),
        ),
      };
    case "routines":
      return {
        Component: createCoreModuleRouteComponent(
          "routines-proactive",
          async () => ({
            Component: (await import("@/features/routines/routines-page"))
              .RoutinesPage,
          }),
        ),
      };
    case "briefing":
      return {
        Component: createExperimentalRouteComponent(
          "voice-companion-bot-fm",
          async () => ({
            Component: (
              await import("@/features/voice-companion/voice-companion-page")
            ).BriefingRoutePage,
          }),
        ),
      };
    case "world-radio":
      return {
        Component: createExperimentalRouteComponent(
          "voice-companion-bot-fm",
          async () => ({
            Component: (await import("@/features/world-radio/world-radio-page"))
              .WorldRadioPage,
          }),
        ),
      };
    case "studio":
      return {
        Component: createExperimentalRouteComponent(
          "live-studio",
          async () => ({
            Component: (await import("@/features/live-studio/live-studio-page"))
              .LiveStudioPage,
          }),
        ),
      };
    case "moments":
      return {
        Component: createCoreModuleRouteComponent(
          "personal-pulse",
          async () => ({
            Component: (await import("@/features/personal-pulse/moments-page"))
              .MomentsPage,
          }),
        ),
      };
    case "ideas":
      return {
        Component: createCoreModuleRouteComponent(
          "personal-pulse",
          async () => ({
            Component: (await import("@/features/personal-pulse/ideas-page"))
              .IdeasPage,
          }),
        ),
      };
    case "goals":
      return {
        Component: createCoreModuleRouteComponent(
          "personal-pulse",
          async () => ({
            Component: (await import("@/features/personal-pulse/goals-page"))
              .GoalsPage,
          }),
        ),
      };
    case "evolution-atlas":
      return {
        Component: (
          await import("@/features/evolution-atlas/evolution-atlas-page")
        ).EvolutionAtlasPage,
      };
    case "wrapped":
      return {
        Component: (await import("@/features/wrapped-lingerx/wrapped-page"))
          .WrappedLingerxPage,
      };
  }
}

export async function prefetchWorkItemDashboardRoute({
  client,
  queryClient,
  requestUrl,
  tenantId,
  workItemId,
}: {
  client: TeamHubClient;
  queryClient: QueryClient;
  requestUrl: string;
  tenantId: string;
  workItemId?: string;
}): Promise<null> {
  void queryClient.prefetchQuery(tenantRoomsQueryOptions(client, tenantId));
  const [
    { createWorkItemDashboardFilters, currentDashboardActorId },
    { tenantWorkItemTargetQueryOptions, tenantWorkItemsDashboardQueryOptions },
    identity,
  ] = await Promise.all([
    import("@/features/work-items/work-item-dashboard-filters"),
    import("@/features/work-items/work-item-queries"),
    queryClient
      .ensureQueryData(teamHubIdentityQueryOptions(client))
      .catch(() => undefined),
  ]);
  const filters = createWorkItemDashboardFilters(
    new URL(requestUrl).searchParams,
  );
  void queryClient.prefetchQuery(
    tenantWorkItemsDashboardQueryOptions(
      client,
      tenantId,
      filters,
      identity ? currentDashboardActorId(identity, tenantId) : undefined,
    ),
  );
  if (workItemId) {
    void queryClient.prefetchQuery(
      tenantWorkItemTargetQueryOptions(client, tenantId, workItemId),
    );
  }
  return null;
}
