import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";

import { agentMemoryQueryKey } from "@/features/rooms/members/agent-memory-panel";
import { useRoomWorkItems } from "@/features/rooms/chat/use-room-work-items";
import {
  roomDocumentsQueryOptions,
  roomRoutinesQueryOptions,
} from "@/features/rooms/room-queries";
import {
  isArchivableRoom,
  useRoomArchive,
} from "@/features/rooms/use-room-archive";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubDocument,
  TeamHubRoom,
  TeamHubRoomListItem,
  TeamHubRoutine,
  TeamHubTenantAgent,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";

const EMPTY_DOCUMENTS: readonly TeamHubDocument[] = [];
const EMPTY_ROUTINES: readonly TeamHubRoutine[] = [];
import { useT } from "@/i18n/use-translation";

import {
  buildHelperDirectory,
  HELPER_CORE_CONTRACT_STATUS,
  resolveHelperProfileFromAgent,
} from "./helper-contract";
import { HelperCreateEditDialog } from "./helper-create-edit-dialog";
import {
  HelperArchiveDialog,
  HelperCompleteGoalDialog,
  HelperNewGoalDialog,
  HelperRestoreDialog,
} from "./helper-lifecycle-dialogs";
import type { HandoffCandidate } from "./helper-model";
import {
  HelperSaveSnippetDialog,
  type HelperSnippetDraft,
} from "./helper-snippet-saver";
import {
  HelperWorkspaceBar,
  parseHelperMaterialEntries,
} from "./helper-workspace-bar";
import { helpersMessages as m } from "./helpers.messages";

/**
 * Lazy-loaded Room-level workspace coordinator for a Direct Helper Room.
 * Hydrates real Work Items, Routines, Documents, and Agent Memory only when
 * needed, and keeps unclassified legacy Agents unobtrusive.
 */
export function HelperRoomWorkspace({
  accountId,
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
  readonly archiveOpen: boolean;
  readonly currentActorId?: string;
  readonly directAgent: TeamHubTenantAgent;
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
  const t = useT();
  const roomArchive = useRoomArchive(tenantId, { showErrorToast: false });
  const [newGoalOpen, setNewGoalOpen] = useState(false);
  const [completingItem, setCompletingItem] = useState<TeamHubWorkItem | null>(
    null,
  );
  const [snippetDraft, setSnippetDraft] = useState<HelperSnippetDraft | null>(
    null,
  );
  const [reuseOpen, setReuseOpen] = useState(false);
  const [archiveError, setArchiveError] = useState<string>();
  const [restoreError, setRestoreError] = useState<string>();

  const directRoomListItem = useMemo(
    () => rooms.find((item) => item.id === room.id),
    [room.id, rooms],
  );
  const helper = useMemo(
    () =>
      resolveHelperProfileFromAgent({
        agent: directAgent,
        currentActorId,
        directRoom: directRoomListItem ?? {
          ...room,
          latest_room_seq: 0,
          read_through_room_seq: 0,
          unread_mention_count: 0,
          unread_message_count: 0,
        },
      }),
    [currentActorId, directAgent, directRoomListItem, room],
  );
  const allHelpers = useMemo(
    () =>
      buildHelperDirectory({
        agents: tenantAgents,
        currentActorId,
        rooms,
      }),
    [currentActorId, rooms, tenantAgents],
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
    enabled: needsRoutines,
  });
  const documentsQuery = useQuery({
    ...roomDocumentsQueryOptions(client, tenantId, room.id),
    enabled: helper.purpose === "reference",
  });
  const memoryQuery = useQuery({
    queryKey: agentMemoryQueryKey(tenantId, directAgent.actor.id),
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/agents/{agentId}/memory", {
          params: {
            path: { agentId: directAgent.actor.id, tenantId },
          },
        }),
      ),
    enabled: needsMaterials,
    staleTime: 30_000,
    retry: false,
  });

  const routines = routinesQuery.data?.items ?? EMPTY_ROUTINES;
  const documents = documentsQuery.data?.items ?? EMPTY_DOCUMENTS;
  const memoryMarkdown = memoryQuery.data?.memory ?? "";

  const materialEntries = useMemo(
    () => parseHelperMaterialEntries({ documents, memoryMarkdown }),
    [documents, memoryMarkdown],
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
            ? `${item.title} — ${item.description.trim().slice(0, 120)}`
            : item.title,
        );
      }
    }
    return [...new Set(entries)];
  }, [materialEntries, workItems.recentlyCompleted]);

  const activeRunsCount = isRunning
    ? Math.max(
        1,
        workItems.all.filter(
          (item) => item.task_execution?.status === "running",
        ).length,
      )
    : workItems.all.filter((item) => item.task_execution?.status === "running")
        .length;

  function handleConfirmArchive() {
    setArchiveError(undefined);
    if (
      !HELPER_CORE_CONTRACT_STATUS.activeHelperArchiveContract &&
      !isArchivableRoom(room)
    ) {
      setArchiveError(t(m.archiveBackendPending));
      return;
    }
    roomArchive.mutate(
      { archived: true, roomId: room.id, roomName: helper.name },
      {
        onError: (cause) => {
          setArchiveError(
            cause instanceof Error && cause.message
              ? cause.message
              : t(m.archiveBackendPending),
          );
        },
        onSuccess: () => {
          onCloseArchive();
        },
      },
    );
  }

  function handleConfirmRestore() {
    setRestoreError(undefined);
    roomArchive.mutate(
      { archived: false, roomId: room.id, roomName: helper.name },
      {
        onError: (cause) => {
          setRestoreError(
            cause instanceof Error && cause.message
              ? cause.message
              : t(m.restoreFailed),
          );
        },
        onSuccess: () => {
          onCloseRestore();
        },
      },
    );
  }

  return (
    <>
      <HelperWorkspaceBar
        activeRunsCount={activeRunsCount}
        documents={documents}
        helper={helper}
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
        onInspectGoal={() => onOpenTaskPanel()}
        onRestore={helper.canArchive ? onOpenRestore : undefined}
        onReuseExperience={() => setReuseOpen(true)}
        routines={routines}
        workItems={workItems.all}
      />

      {editOpen ? (
        <HelperCreateEditDialog
          accountId={accountId}
          editTarget={{
            actorId: directAgent.actor.id,
            configurationRevision: directAgent.configuration_revision,
            description: directAgent.description ?? "",
            enabledRoutines: routines.filter((item) => item.enabled),
            expectation: helper.expectation,
            instructions: directAgent.instructions ?? "",
            isWorking: activeRunsCount > 0,
            name: directAgent.actor.display_name,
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
            actorId: directAgent.actor.id,
            experienceCandidates: reuseExperienceCandidates,
            name: helper.name,
          }}
          tenantId={tenantId}
        />
      ) : null}

      {newGoalOpen ? (
        <HelperNewGoalDialog
          assigneeActorId={directAgent.actor.id}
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
          sourceHelperActorId={directAgent.actor.id}
          sourceHelperName={helper.name}
          tenantId={tenantId}
          workItem={completingItem}
        />
      ) : null}

      {snippetDraft ? (
        <HelperSaveSnippetDialog
          defaultTargetActorId={directAgent.actor.id}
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
          isPending={roomArchive.isPending}
          onClose={() => {
            setArchiveError(undefined);
            onCloseArchive();
          }}
          onConfirmArchive={handleConfirmArchive}
          purpose={helper.purpose}
          routines={routines}
          workItems={workItems.all}
        />
      ) : null}

      {restoreOpen ? (
        <HelperRestoreDialog
          error={restoreError}
          helperName={helper.name}
          isPending={roomArchive.isPending}
          onClose={() => {
            setRestoreError(undefined);
            onCloseRestore();
          }}
          onConfirmRestore={handleConfirmRestore}
        />
      ) : null}
    </>
  );
}
