import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import { showToast } from "@/components/ui/toast-store";
import { useRoomWorkItems } from "@/features/rooms/chat/use-room-work-items";
import {
  roomDocumentsQueryOptions,
  roomRoutinesQueryOptions,
} from "@/features/rooms/room-queries";
import { QuietPatrolTracePill } from "@/features/routines/clarity-lingerx/quiet-patrol-trace-pill";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubDocument,
  TeamHubHelperKnowledgeSource,
  TeamHubRoom,
  TeamHubRoomListItem,
  TeamHubRoutine,
  TeamHubTenantAgent,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { uxResilienceSecurityMessages as uxr } from "@/i18n/ux-resilience-security.messages";
import { sliceUnicodeCodePoints } from "@/lib/unicode-slice";

import { ActiveGuardrailsPill } from "./guardrails-lingerx/active-guardrails-pill";
import {
  archiveHelper,
  buildHelperDirectory,
  deleteHelperKnowledgeSource,
  helperArchivePreviewQueryOptions,
  helperMemoryQueryKey,
  helperOverviewQueryOptions,
  resolveHelperProfile,
  restoreHelper,
} from "./helper-contract";
import { HelperCreateEditDialog } from "./helper-create-edit-dialog";
import {
  HelperArchiveDialog,
  HelperCompleteGoalDialog,
  HelperNewGoalDialog,
  HelperRestoreDialog,
} from "./helper-lifecycle-dialogs";
import type { HandoffCandidate } from "./helper-model";
import { latestHelperAgent } from "./helper-overview";
import {
  HelperSaveSnippetDialog,
  type HelperSnippetDraft,
} from "./helper-snippet-saver";
import {
  HelperWorkspaceBar,
  parseHelperMaterialEntries,
} from "./helper-workspace-bar";
import { helperUiMsg as sm } from "./ui.messages";
import { helpersMessages as m } from "./helpers.messages";

const EMPTY_DOCUMENTS: readonly TeamHubDocument[] = [];
const EMPTY_ROUTINES: readonly TeamHubRoutine[] = [];
const EMPTY_KNOWLEDGE_SOURCES: readonly TeamHubHelperKnowledgeSource[] = [];

/**
 * Lazy-loaded Room-level workspace coordinator for a Direct Helper Room
 * (both active and archived Sponsor-owned Helpers).
 * Hydrates authoritative server data from `helper-overview` and
 * `archive-preview`, wiring real archive, restore, goal completion, handoff,
 * and knowledge-source mutations.
 */
export function HelperRoomWorkspace({
  accountId,
  agentActorId,
  archiveOpen,
  currentActorId,
  directAgent,
  editOpen,
  isRunning,
  onCloseArchive,
  onCloseEdit,
  onCloseRestore,
  onOpenRestore,
  onOpenRoutines,
  onOpenTaskPanel,
  restoreOpen,
  room,
  rooms,
  tenantAgents,
  tenantId,
}: {
  readonly accountId: string;
  readonly agentActorId: string;
  readonly archiveOpen: boolean;
  readonly currentActorId?: string;
  readonly directAgent?: TeamHubTenantAgent;
  readonly editOpen: boolean;
  readonly isRunning: boolean;
  readonly onCloseArchive: () => void;
  readonly onCloseEdit: () => void;
  readonly onCloseRestore: () => void;
  readonly onOpenRestore: () => void;
  readonly onOpenRoutines: () => void;
  readonly onOpenTaskPanel: () => void;
  readonly restoreOpen: boolean;
  readonly room: TeamHubRoom;
  readonly rooms: readonly TeamHubRoomListItem[];
  readonly tenantAgents: readonly TeamHubTenantAgent[];
  readonly tenantId: string;
}) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const t = useT();
  const [newGoalOpen, setNewGoalOpen] = useState(false);
  const [completingItem, setCompletingItem] = useState<TeamHubWorkItem | null>(
    null,
  );
  const [snippetDraft, setSnippetDraft] = useState<HelperSnippetDraft | null>(
    null,
  );
  const [reuseOpen, setReuseOpen] = useState(false);
  const [deleteKnowledgeError, setDeleteKnowledgeError] = useState<
    string | null
  >(null);
  const [deletingKnowledgeSourceIds, setDeletingKnowledgeSourceIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const deletingKnowledgeIdsRef = useRef<Set<string>>(new Set());
  const archiveInFlightRef = useRef(false);
  const restoreInFlightRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const overviewQuery = useQuery({
    ...helperOverviewQueryOptions(client, tenantId, agentActorId),
    enabled: Boolean(agentActorId) && typeof client.api?.GET === "function",
    retry: false,
  });

  const archivePreviewQuery = useQuery({
    ...helperArchivePreviewQueryOptions(client, tenantId, agentActorId),
    enabled:
      archiveOpen &&
      Boolean(agentActorId) &&
      typeof client.api?.GET === "function",
    retry: false,
  });

  const resolvedAgent = latestHelperAgent(
    overviewQuery.data?.agent,
    directAgent,
  );

  const safeRooms = useMemo<readonly TeamHubRoomListItem[]>(
    () => (Array.isArray(rooms) ? rooms : []),
    [rooms],
  );
  const safeTenantAgents = useMemo<readonly TeamHubTenantAgent[]>(
    () => (Array.isArray(tenantAgents) ? tenantAgents : []),
    [tenantAgents],
  );

  const directRoomListItem = useMemo(
    () => safeRooms.find((item) => item.id === room.id),
    [room.id, safeRooms],
  );
  const helper = useMemo(() => {
    if (resolvedAgent) {
      return resolveHelperProfile({
        agent: resolvedAgent,
        currentActorId,
        directRoom: directRoomListItem ?? {
          ...room,
          latest_room_seq: 0,
          read_through_room_seq: 0,
          unread_mention_count: 0,
          unread_message_count: 0,
        },
      });
    }
    return {
      actorId: agentActorId,
      archived: Boolean(room.archived_at || room.direct_peer_archived),
      archivedAt: room.archived_at,
      canArchive: false,
      canEdit: false,
      canWriteMaterials: false,
      configurationRevision: 1,
      description: room.description ?? "",
      isAnotherMe: false,
      name: room.direct_peer?.display_name ?? room.name,
      roomId: room.id,
    };
  }, [agentActorId, currentActorId, directRoomListItem, resolvedAgent, room]);

  const allHelpers = useMemo(
    () =>
      buildHelperDirectory({
        agents: safeTenantAgents,
        currentActorId,
        rooms: safeRooms,
      }),
    [currentActorId, safeRooms, safeTenantAgents],
  );

  const needsWorkItems = Boolean(
    helper.purpose === "goal" || archiveOpen || reuseOpen || completingItem,
  );
  const needsRoutines = Boolean(
    helper.purpose === "ongoing" || editOpen || archiveOpen,
  );
  const needsMaterials = Boolean(
    helper.purpose === "reference" || reuseOpen || completingItem,
  );

  const workItems = useRoomWorkItems({
    client,
    enabled: needsWorkItems,
    includeAssigned: true,
    roomId: room.id,
    tenantId,
  });
  const routinesQuery = useQuery({
    ...roomRoutinesQueryOptions(client, tenantId, room.id),
    enabled: needsRoutines && !overviewQuery.data,
  });
  const documentsQuery = useQuery({
    ...roomDocumentsQueryOptions(client, tenantId, room.id),
    enabled: helper.purpose === "reference",
  });
  const memoryQuery = useQuery({
    queryKey: helperMemoryQueryKey(tenantId, agentActorId),
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/agents/{agentId}/memory", {
          params: {
            path: { agentId: agentActorId, tenantId },
          },
        }),
      ),
    enabled: needsMaterials,
    staleTime: 30_000,
    retry: false,
  });

  const routines: readonly TeamHubRoutine[] = Array.isArray(
    overviewQuery.data?.routines,
  )
    ? overviewQuery.data.routines.filter(
        (item): item is TeamHubRoutine =>
          Boolean(item) && typeof item === "object",
      )
    : Array.isArray(routinesQuery.data?.items)
      ? routinesQuery.data.items.filter(
          (item): item is TeamHubRoutine =>
            Boolean(item) && typeof item === "object",
        )
      : EMPTY_ROUTINES;
  const documents: readonly TeamHubDocument[] = Array.isArray(
    documentsQuery.data?.items,
  )
    ? documentsQuery.data.items
    : EMPTY_DOCUMENTS;
  const knowledgeSources: readonly TeamHubHelperKnowledgeSource[] =
    Array.isArray(overviewQuery.data?.knowledge_sources)
      ? overviewQuery.data.knowledge_sources
      : EMPTY_KNOWLEDGE_SOURCES;
  const memoryMarkdown = memoryQuery.data?.memory ?? "";

  const materialEntries = useMemo(
    () =>
      parseHelperMaterialEntries({
        documents,
        knowledgeSources,
        memoryMarkdown,
      }),
    [documents, knowledgeSources, memoryMarkdown],
  );

  const handoffCandidates = useMemo<HandoffCandidate[]>(() => {
    const candidates: HandoffCandidate[] = [];
    if (completingItem?.description?.trim()) {
      candidates.push({
        id: `wi:${completingItem.id}`,
        title: completingItem.title,
        content: completingItem.description.trim(),
      });
    }
    for (const entry of materialEntries.slice(0, 6)) {
      if (entry.preview) {
        candidates.push({
          id: entry.id,
          title: entry.title,
          content: entry.preview,
        });
      }
    }
    return candidates;
  }, [completingItem, materialEntries]);

  const reuseExperienceCandidates = useMemo(() => {
    const entries: string[] = [];
    for (const entry of materialEntries.slice(0, 6)) {
      entries.push(
        entry.preview ? `${entry.title}: ${entry.preview}` : entry.title,
      );
    }
    for (const item of workItems.recentlyCompleted.slice(0, 4)) {
      if (item.state === "resolved" && item.title) {
        entries.push(
          item.description?.trim()
            ? `${item.title} — ${sliceUnicodeCodePoints(item.description.trim(), 120)}`
            : item.title,
        );
      }
    }
    return [...new Set(entries)];
  }, [materialEntries, workItems.recentlyCompleted]);

  const pendingDecisionsCount = Array.isArray(
    overviewQuery.data?.pending_decisions,
  )
    ? overviewQuery.data.pending_decisions.length
    : 0;

  const activeRunsCount = Math.max(
    overviewQuery.data?.active_run_count ?? 0,
    isRunning ? 1 : 0,
    workItems.all.filter((item) => item.task_execution?.status === "running")
      .length,
  );

  const archiveMutation = useMutation({
    mutationFn: () =>
      archiveHelper(client, queryClient, {
        activeRunPolicy: "block",
        agentId: agentActorId,
        expectedConfigurationRevision:
          archivePreviewQuery.data?.configuration_revision ??
          helper.configurationRevision,
        openWorkPolicy: "keep_open",
        pendingDecisionPolicy: "keep_open",
        roomId: room.id,
        tenantId,
      }),
    onSettled: () => {
      archiveInFlightRef.current = false;
    },
    onSuccess: () => {
      showToast({
        message: t(sm.archiveSuccess, { name: helper.name }),
        tone: "neutral",
      });
      onCloseArchive();
    },
  });

  const restoreMutation = useMutation({
    mutationFn: () =>
      restoreHelper(client, queryClient, {
        agentId: agentActorId,
        expectedConfigurationRevision: helper.configurationRevision,
        roomId: room.id,
        tenantId,
      }),
    onSettled: () => {
      restoreInFlightRef.current = false;
    },
    onSuccess: () => {
      showToast({
        message: t(sm.restoreSuccess, { name: helper.name }),
        tone: "success",
      });
      onCloseRestore();
    },
  });

  function handleConfirmArchive() {
    if (archiveInFlightRef.current || archiveMutation.isPending) return;
    archiveInFlightRef.current = true;
    archiveMutation.mutate();
  }

  function handleConfirmRestore() {
    if (restoreInFlightRef.current || restoreMutation.isPending) return;
    restoreInFlightRef.current = true;
    restoreMutation.mutate();
  }

  const deleteKnowledgeMutation = useMutation({
    mutationFn: (sourceId: string) =>
      deleteHelperKnowledgeSource(client, queryClient, {
        agentId: agentActorId,
        sourceId,
        tenantId,
      }),
  });

  async function handleDeleteKnowledgeSource(sourceId: string) {
    if (deletingKnowledgeIdsRef.current.has(sourceId)) return;
    deletingKnowledgeIdsRef.current.add(sourceId);
    setDeleteKnowledgeError(null);
    setDeletingKnowledgeSourceIds((prev) => {
      const next = new Set(prev);
      next.add(sourceId);
      return next;
    });
    try {
      await deleteKnowledgeMutation.mutateAsync(sourceId);
    } catch (cause) {
      if (mountedRef.current) {
        const message =
          cause instanceof TeamHubError && cause.message.trim()
            ? cause.message
            : t(uxr.helperDeleteKnowledgeFailed);
        setDeleteKnowledgeError(message);
      }
    } finally {
      deletingKnowledgeIdsRef.current.delete(sourceId);
      if (mountedRef.current) {
        setDeletingKnowledgeSourceIds((prev) => {
          if (!prev.has(sourceId)) return prev;
          const next = new Set(prev);
          next.delete(sourceId);
          return next;
        });
      }
    }
  }

  const archiveError = archiveMutation.error
    ? archiveMutation.error instanceof TeamHubError &&
      archiveMutation.error.message
      ? archiveMutation.error.message
      : t(m.archiveBackendPending)
    : undefined;
  const restoreError = restoreMutation.error
    ? restoreMutation.error instanceof TeamHubError &&
      restoreMutation.error.message
      ? restoreMutation.error.message
      : t(m.restoreFailed)
    : undefined;

  return (
    <>
      <HelperWorkspaceBar
        activeRunsCount={activeRunsCount}
        deleteKnowledgeError={deleteKnowledgeError}
        deletingKnowledgeSourceIds={deletingKnowledgeSourceIds}
        documents={documents}
        guardrailsSlot={
          !helper.archived && resolvedAgent ? (
            <ActiveGuardrailsPill
              agent={resolvedAgent}
              canEdit={helper.canEdit}
              embeddedInWorkspaceBar
              knowledgeSources={knowledgeSources}
              roomId={room.id}
              tenantId={tenantId}
            />
          ) : undefined
        }
        helper={helper}
        knowledgeSources={knowledgeSources}
        memoryMarkdown={memoryMarkdown}
        onAddGoal={() => setNewGoalOpen(true)}
        onAddMaterial={() =>
          setSnippetDraft({
            content: "",
            sourceLabel: helper.name,
          })
        }
        onCompleteGoal={(item) => setCompletingItem(item)}
        onConfigureReminders={onOpenRoutines}
        onDeleteKnowledgeSource={(sourceId) =>
          void handleDeleteKnowledgeSource(sourceId)
        }
        onDismissDeleteKnowledgeError={() => setDeleteKnowledgeError(null)}
        onInspectGoal={() => onOpenTaskPanel()}
        onRestore={helper.canArchive ? onOpenRestore : undefined}
        onReuseExperience={() => setReuseOpen(true)}
        pendingDecisionsCount={pendingDecisionsCount}
        quietTraceSlot={
          !helper.archived &&
          helper.purpose === "ongoing" &&
          routines.length > 0 ? (
            <QuietPatrolTracePill
              onInspectRoutines={onOpenRoutines}
              routines={routines}
            />
          ) : undefined
        }
        routines={routines}
        workItems={workItems.all}
      />

      {editOpen && resolvedAgent ? (
        <HelperCreateEditDialog
          accountId={accountId}
          editTarget={{
            actorId: resolvedAgent.actor.id,
            configurationRevision: resolvedAgent.configuration_revision,
            description: resolvedAgent.description ?? "",
            enabledRoutines: routines.filter(
              (item): item is TeamHubRoutine =>
                Boolean(item) && typeof item === "object" && item.enabled,
            ),
            expectation: helper.expectation,
            instructions: resolvedAgent.instructions ?? "",
            isWorking: activeRunsCount > 0,
            name: resolvedAgent.actor.display_name,
            purpose: helper.purpose,
          }}
          mode="edit"
          onClose={onCloseEdit}
          tenantId={tenantId}
        />
      ) : null}

      {reuseOpen ? (
        <HelperCreateEditDialog
          accountId={accountId}
          existingHelpers={allHelpers}
          mode="reuse"
          onClose={() => setReuseOpen(false)}
          reuseSource={{
            actorId: agentActorId,
            experienceCandidates: reuseExperienceCandidates,
            name: helper.name,
          }}
          tenantId={tenantId}
        />
      ) : null}

      {newGoalOpen ? (
        <HelperNewGoalDialog
          assigneeActorId={agentActorId}
          helperName={helper.name}
          onClose={() => setNewGoalOpen(false)}
          roomId={room.id}
          tenantId={tenantId}
        />
      ) : null}

      {completingItem ? (
        <HelperCompleteGoalDialog
          candidates={handoffCandidates}
          helpers={allHelpers}
          onClose={() => setCompletingItem(null)}
          roomId={room.id}
          sourceHelperActorId={agentActorId}
          sourceHelperName={helper.name}
          tenantId={tenantId}
          workItem={completingItem}
        />
      ) : null}

      {snippetDraft ? (
        <HelperSaveSnippetDialog
          defaultTargetActorId={agentActorId}
          draft={snippetDraft}
          helpers={allHelpers}
          onClose={() => setSnippetDraft(null)}
          tenantId={tenantId}
        />
      ) : null}

      {archiveOpen ? (
        <HelperArchiveDialog
          activeRunsCount={activeRunsCount}
          error={archiveError}
          helperName={helper.name}
          isPending={archiveMutation.isPending}
          onClose={() => {
            if (archiveInFlightRef.current || archiveMutation.isPending) return;
            archiveMutation.reset();
            onCloseArchive();
          }}
          onConfirmArchive={handleConfirmArchive}
          pendingDecisionsCount={pendingDecisionsCount}
          purpose={helper.purpose}
          routines={routines}
          serverPreview={archivePreviewQuery.data}
          workItems={workItems.all}
        />
      ) : null}

      {restoreOpen ? (
        <HelperRestoreDialog
          error={restoreError}
          helperName={helper.name}
          isPending={restoreMutation.isPending}
          onClose={() => {
            if (restoreInFlightRef.current || restoreMutation.isPending) return;
            restoreMutation.reset();
            onCloseRestore();
          }}
          onConfirmRestore={handleConfirmRestore}
        />
      ) : null}
    </>
  );
}
