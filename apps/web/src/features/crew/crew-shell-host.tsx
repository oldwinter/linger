import { useQuery, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useEffect, useLayoutEffect, useRef } from "react";

import type { CrewOrganizerOpenIntent } from "@/features/rooms/interface-mode/workspace-context";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";

import { CrewBackgroundPill } from "./crew-background-pill";
import {
  hydrateCrewDiagnosisFromOverview,
  releaseCrewDiagnosisScopeHost,
  resetCrewDiagnosisScope,
  retainCrewDiagnosisScopeHost,
} from "./crew-diagnosis-store";
import { crewScopeKey } from "./crew-model";
import { CrewProactiveCard } from "./crew-proactive-card";
import { crewOverviewQueryOptions, useCrewAdapter } from "./crew-queries";
import type { CrewApiAdapter } from "./crew-transport";

const LazyCrewOrganizerDialog = lazy(async () => ({
  default: (await import("./crew-organizer-dialog")).CrewOrganizerDialog,
}));

export type CrewShellHostProps =
  | {
      readonly accountId: string;
      readonly anotherMeActorId?: string;
      readonly anotherMeRoomId?: string;
      readonly intent: CrewOrganizerOpenIntent;
      readonly mode: "dialog";
      readonly onClose: () => void;
      readonly rooms: readonly TeamHubRoomListItem[];
      readonly tenantId: string;
    }
  | {
      readonly accountId: string;
      readonly activeRoom?: TeamHubRoomListItem;
      readonly anotherMeRoomId?: string;
      readonly busy: boolean;
      readonly mode: "proactive";
      readonly onOpenOrganizer: (intent: CrewOrganizerOpenIntent) => void;
      readonly tenantId: string;
    }
  | {
      readonly accountId: string;
      readonly adapter?: CrewApiAdapter;
      readonly anotherMeRoomId?: string;
      readonly mode: "background";
      readonly onOpenOrganizer: (intent: CrewOrganizerOpenIntent) => void;
      readonly tenantId: string;
    }
  | {
      readonly accountId: string;
      readonly adapter?: CrewApiAdapter;
      readonly anotherMeActorId?: string;
      readonly anotherMeRoomId?: string;
      readonly intent: CrewOrganizerOpenIntent | null;
      readonly mode: "workspace";
      readonly onClose: () => void;
      readonly onOpenOrganizer: (intent: CrewOrganizerOpenIntent) => void;
      readonly rooms: readonly TeamHubRoomListItem[];
      readonly tenantId: string;
    };

function CrewBackgroundStatusHost({
  accountId,
  adapter: providedAdapter,
  onOpenOrganizer,
  tenantId,
}: {
  readonly accountId: string;
  readonly adapter?: CrewApiAdapter;
  readonly onOpenOrganizer: (intent: CrewOrganizerOpenIntent) => void;
  readonly tenantId: string;
}) {
  const queryClient = useQueryClient();
  const adapter = useCrewAdapter(providedAdapter);
  const scopeKey = crewScopeKey(accountId, tenantId);

  const overviewQuery = useQuery({
    ...crewOverviewQueryOptions(adapter, tenantId, accountId),
    enabled: Boolean(accountId && tenantId),
  });

  useEffect(() => {
    hydrateCrewDiagnosisFromOverview({
      accountId,
      adapter,
      overview: overviewQuery.data,
      queryClient,
      tenantId,
    });
  }, [accountId, adapter, overviewQuery.data, queryClient, tenantId]);

  const runtimeRef = useRef({ accountId, adapter, queryClient, tenantId });
  useLayoutEffect(() => {
    runtimeRef.current = { accountId, adapter, queryClient, tenantId };
  }, [accountId, adapter, queryClient, tenantId]);

  const prevScopeKeyRef = useRef(scopeKey);
  useEffect(() => {
    const prevScope = prevScopeKeyRef.current;
    if (prevScope !== scopeKey) {
      resetCrewDiagnosisScope(prevScope);
      prevScopeKeyRef.current = scopeKey;
    }
    retainCrewDiagnosisScopeHost(scopeKey, runtimeRef.current);
    return () => {
      releaseCrewDiagnosisScopeHost(scopeKey);
    };
  }, [scopeKey]);

  return (
    <CrewBackgroundPill
      onOpenOrganizer={(suggestionId) =>
        onOpenOrganizer({
          entry: "manual",
          ...(suggestionId ? { initialStep: "preview", suggestionId } : {}),
        })
      }
      scopeKey={scopeKey}
    />
  );
}

/**
 * Single lazy shell entrypoint for Crew UI so `room-shell.tsx` adds only one
 * dynamic import stub to the Room Chat static JavaScript closure while keeping
 * `CrewOrganizerDialog` split into its own chunk until opened.
 */
export default function CrewShellHost(props: CrewShellHostProps) {
  if (props.mode === "dialog") {
    const anotherMeName =
      props.rooms.find((room) => room.id === props.anotherMeRoomId)?.direct_peer
        ?.display_name ?? "Another Me";
    return (
      <Suspense fallback={null}>
        <LazyCrewOrganizerDialog
          accountId={props.accountId}
          anotherMeActorId={props.anotherMeActorId}
          anotherMeName={anotherMeName}
          intent={props.intent}
          key={`${props.accountId}:${props.tenantId}:${props.intent.revisionId ?? props.intent.suggestionId ?? "manual"}`}
          onClose={props.onClose}
          tenantId={props.tenantId}
        />
      </Suspense>
    );
  }

  if (props.mode === "workspace") {
    const anotherMeName =
      props.rooms.find((room) => room.id === props.anotherMeRoomId)?.direct_peer
        ?.display_name ?? "Another Me";
    return (
      <>
        {props.accountId && props.tenantId ? (
          <CrewBackgroundStatusHost
            accountId={props.accountId}
            adapter={props.adapter}
            onOpenOrganizer={props.onOpenOrganizer}
            tenantId={props.tenantId}
          />
        ) : null}
        {props.intent ? (
          <Suspense fallback={null}>
            <LazyCrewOrganizerDialog
              accountId={props.accountId}
              adapter={props.adapter}
              anotherMeActorId={props.anotherMeActorId}
              anotherMeName={anotherMeName}
              intent={props.intent}
              key={`${props.accountId}:${props.tenantId}:${props.intent.revisionId ?? props.intent.suggestionId ?? "manual"}`}
              onClose={props.onClose}
              tenantId={props.tenantId}
            />
          </Suspense>
        ) : null}
      </>
    );
  }

  if (props.mode === "background") {
    return (
      <CrewBackgroundStatusHost
        accountId={props.accountId}
        adapter={props.adapter}
        onOpenOrganizer={props.onOpenOrganizer}
        tenantId={props.tenantId}
      />
    );
  }

  return (
    <CrewProactiveCard
      accountId={props.accountId}
      activeRoomId={props.activeRoom?.id}
      anotherMeRoomId={props.anotherMeRoomId}
      busy={props.busy}
      isChannel={Boolean(props.activeRoom?.channel)}
      isDirectRoom={props.activeRoom?.kind === "direct"}
      isSideChat={false}
      onOpenOrganizer={props.onOpenOrganizer}
      tenantId={props.tenantId}
    />
  );
}
