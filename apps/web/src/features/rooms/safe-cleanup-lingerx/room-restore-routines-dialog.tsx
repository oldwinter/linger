import type { QueryClient } from "@tanstack/react-query";
import { useId, useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import {
  roomQueryKey,
  roomRoutinesQueryOptions,
  tenantRoomsQueryKey,
} from "@/features/rooms/room-queries";
import { roomSideChatsQueryOptions } from "@/features/rooms/side-chat/side-chat-queries";
import { routineDisplayName } from "@/features/routines/routines-model";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubRoom,
  TeamHubRoomPage,
  TeamHubRoutine,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { activeStandardSideChats } from "./idle-side-chats";
import { roomArchiveRoutinesMessages as m } from "./room-archive-routines.messages";
import {
  filterActiveRoutinesForArchive,
  formatRoutineScheduleTime,
  isExpiredOneShotRoutine,
  isOneShotRoutine,
  routineSummaryLine,
  routineTypeBadgeLabel,
} from "./room-routines-impact-list";
import { cleanupMessages } from "./safe-cleanup.messages";
import { useCleanupOnline } from "./use-cleanup-online";

export interface RoomArchiveIntent {
  keepChildIds?: readonly string[];
  pauseRoutineIds?: readonly string[];
  archived: boolean;
  roomId: string;
  roomName: string;
}

export interface ArchiveGuardCallbacks {
  onSuccess?: (room: TeamHubRoom) => void;
  onError?: (error: Error) => void;
  onSettled?: () => void;
}

export type ArchiveTarget = Pick<
  TeamHubRoom,
  "id" | "kind" | "name" | "archived_at"
>;

export type RoomArchiveGuardCheckResult =
  | {
      readonly kind: "archive";
      readonly ids: string[];
      readonly routines: TeamHubRoutine[];
    }
  | {
      readonly kind: "restore";
      readonly ids: string[];
      readonly routines: TeamHubRoutine[];
    };

export function needsArchiveGuardPrompt(
  res: RoomArchiveGuardCheckResult,
): boolean {
  return res.kind === "restore"
    ? partitionRoutinesForRestore(res.routines).selectable.length > 0
    : res.ids.length > 0 || res.routines.length > 0;
}

export class ArchiveGuardError extends Error {
  readonly source: "routines" | "sideChats";

  constructor(source: "routines" | "sideChats", cause: unknown) {
    super(`Archive guard ${source} lookup failed`);
    this.source = source;
    this.cause = cause;
  }
}

export function archiveGuardFailureMessage(
  room: Pick<TeamHubRoom, "archived_at" | "kind">,
  isEverydayMode: boolean,
  error: unknown,
) {
  if (
    room.archived_at ||
    room.kind !== "room" ||
    (error instanceof ArchiveGuardError && error.source === "routines")
  ) {
    return isEverydayMode ? m.loadFailedEveryday : m.loadFailedEngineering;
  }
  return cleanupMessages.unavailable;
}

export function resolveArchiveTargetFromCache(
  queryClient: QueryClient,
  tenantId: string,
  intent: {
    readonly archived: boolean;
    readonly roomId: string;
    readonly roomName: string;
  },
): Pick<TeamHubRoom, "archived_at" | "id" | "kind" | "name"> {
  const cachedRoom = queryClient.getQueryData<TeamHubRoom>(
    roomQueryKey(tenantId, intent.roomId),
  );
  const listRoom = cachedRoom
    ? undefined
    : queryClient
        .getQueryData<TeamHubRoomPage>(tenantRoomsQueryKey(tenantId))
        ?.items?.find((item) => item.id === intent.roomId);
  const kind = cachedRoom?.kind ?? listRoom?.kind ?? "direct";
  return {
    id: intent.roomId,
    name: intent.roomName,
    kind,
    archived_at: intent.archived ? undefined : "archived",
  };
}

export async function inspectRoomArchiveGuard(
  client: TeamHubClient,
  queryClient: QueryClient,
  tenantId: string,
  room: Pick<TeamHubRoom, "archived_at" | "id" | "kind">,
): Promise<RoomArchiveGuardCheckResult> {
  const fetchRoutines = () =>
    queryClient
      .fetchQuery({
        ...roomRoutinesQueryOptions(client, tenantId, room.id),
        staleTime: 0,
        retry: false,
      })
      .catch((err: unknown) => {
        throw new ArchiveGuardError("routines", err);
      });
  if (room.archived_at) {
    const routinesPage = await fetchRoutines();
    return { kind: "restore", ids: [], routines: routinesPage.items };
  }
  const [sideChats, routinesPage] = await Promise.all([
    room.kind === "room"
      ? queryClient
          .fetchQuery({
            ...roomSideChatsQueryOptions(client, tenantId, room.id, true),
            staleTime: 0,
            retry: false,
          })
          .catch((err: unknown) => {
            throw new ArchiveGuardError("sideChats", err);
          })
      : Promise.resolve({ items: [] }),
    fetchRoutines(),
  ]);
  return {
    kind: "archive",
    ids: activeStandardSideChats(sideChats.items, room.id).map(
      (item) => item.id,
    ),
    routines: filterActiveRoutinesForArchive(routinesPage.items, Date.now()),
  };
}

export interface RestoreRoutinesPartition {
  readonly selectable: readonly TeamHubRoutine[];
  readonly expiredOneShots: readonly TeamHubRoutine[];
}

/**
 * Splits archived Room routines into restore-selectable items (enabled before
 * archive and not expired) and expired one-shot notices. Manually paused
 * routines (enabled=false) are excluded to avoid noise.
 */
export function partitionRoutinesForRestore(
  routines: readonly TeamHubRoutine[],
  nowMs: number = Date.now(),
): RestoreRoutinesPartition {
  const selectable: TeamHubRoutine[] = [];
  const expiredOneShots: TeamHubRoutine[] = [];
  for (const routine of routines) {
    if (!routine.enabled) continue;
    if (isOneShotRoutine(routine) && isExpiredOneShotRoutine(routine, nowMs)) {
      expiredOneShots.push(routine);
    } else {
      selectable.push(routine);
    }
  }
  return { selectable, expiredOneShots };
}

export function RoomRestoreRoutinesDialog({
  error,
  name,
  nowMs,
  onClose,
  onConfirm,
  pending = false,
  routines,
}: {
  error?: string | null;
  name: string;
  nowMs?: number;
  onClose: () => void;
  onConfirm: (pauseRoutineIds: string[]) => void;
  pending?: boolean;
  routines: readonly TeamHubRoutine[];
}) {
  const t = useT();
  const isEverydayMode = Boolean(useInterfaceMode()?.simple);
  const online = useCleanupOnline();
  const listId = useId();
  const effectiveNow = useMemo(() => nowMs ?? Date.now(), [nowMs]);
  const { selectable, expiredOneShots } = useMemo(
    () => partitionRoutinesForRestore(routines, effectiveNow),
    [routines, effectiveNow],
  );
  const [checkedIds, setCheckedIds] = useState<Set<string>>(
    () => new Set(selectable.map((item) => item.id)),
  );

  const selectedCount = selectable.reduce(
    (acc, item) => acc + (checkedIds.has(item.id) ? 1 : 0),
    0,
  );
  const allSelected =
    selectable.length > 0 && selectedCount === selectable.length;
  const noneSelected = selectedCount === 0;

  function toggleRoutine(id: string) {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function handleConfirm() {
    const confirmNowMs = nowMs ?? Date.now();
    const pauseIds = selectable
      .filter(
        (item) =>
          !checkedIds.has(item.id) &&
          !isExpiredOneShotRoutine(item, confirmNowMs),
      )
      .map((item) => item.id);
    onConfirm(pauseIds);
  }

  return (
    <ModalDialog
      closeDisabled={pending}
      description={t(
        isEverydayMode
          ? m.restoreDescriptionEveryday
          : m.restoreDescriptionEngineering,
      )}
      footer={
        <>
          <Button disabled={pending} onClick={onClose}>
            {t(commonMessages.cancel)}
          </Button>
          <Button
            data-voice-risk="never"
            disabled={!online || pending}
            loading={pending}
            onClick={handleConfirm}
            tone="primary"
          >
            {t(m.restoreConfirmAction)}
          </Button>
        </>
      }
      onClose={onClose}
      size="sm"
      title={t(
        isEverydayMode ? m.restoreTitleEveryday : m.restoreTitleEngineering,
        { name },
      )}
    >
      <div
        className="grid gap-3 px-5 py-1"
        data-testid="room-restore-routines-dialog"
      >
        {selectable.length > 0 ? (
          <div className="grid gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-app-muted tabular-nums" id={listId}>
                {t(m.restoreSummarySelected, {
                  selected: selectedCount,
                  total: selectable.length,
                })}
              </span>
              <div className="flex items-center gap-1.5">
                <Button
                  data-voice-readonly=""
                  disabled={pending || allSelected}
                  onClick={() =>
                    setCheckedIds(new Set(selectable.map((item) => item.id)))
                  }
                  size="compact"
                  tone="ghost"
                >
                  {t(m.resumeAll)}
                </Button>
                <Button
                  data-voice-readonly=""
                  disabled={pending || noneSelected}
                  onClick={() => setCheckedIds(new Set())}
                  size="compact"
                  tone="ghost"
                >
                  {t(m.keepAllPaused)}
                </Button>
              </div>
            </div>
            <div
              aria-labelledby={listId}
              className="grid max-h-64 gap-2 overflow-y-auto"
              role="group"
            >
              {selectable.map((routine) => {
                const title = routineDisplayName(routine, t(m.untitledRoutine));
                const typeLabel = routineTypeBadgeLabel(routine, t);
                const summary = routineSummaryLine(routine, t);
                const checked = checkedIds.has(routine.id);
                return (
                  <label
                    aria-label={title}
                    className="flex cursor-pointer items-start gap-3 rounded-xl border border-border p-3 has-checked:border-primary has-checked:bg-primary/5"
                    key={routine.id}
                  >
                    <input
                      checked={checked}
                      className="mt-0.5 shrink-0 accent-primary"
                      data-voice-readonly=""
                      disabled={pending}
                      onChange={() => toggleRoutine(routine.id)}
                      type="checkbox"
                    />
                    <span className="grid min-w-0 flex-1 gap-0.5">
                      <span className="flex flex-wrap items-center justify-between gap-1.5">
                        <span className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">
                          {title}
                        </span>
                        <span className="shrink-0 rounded-full border border-border px-2 py-0.5 text-xs text-app-muted">
                          {typeLabel}
                        </span>
                      </span>
                      <span className="text-xs leading-5 text-app-muted tabular-nums [overflow-wrap:anywhere]">
                        {summary}
                      </span>
                    </span>
                  </label>
                );
              })}
            </div>
          </div>
        ) : null}

        {expiredOneShots.length > 0 ? (
          <section
            aria-label={t(m.expiredSectionTitle)}
            className="grid gap-1.5 rounded-xl border border-border bg-muted/40 p-3"
            data-testid="room-restore-expired-routines"
          >
            <p className="text-xs font-medium text-foreground">
              {t(m.expiredSectionTitle)}
            </p>
            <p className="text-xs leading-5 text-app-muted">
              {t(m.expiredSectionHint)}
            </p>
            <ul className="grid gap-1">
              {expiredOneShots.map((routine) => {
                const title = routineDisplayName(routine, t(m.untitledRoutine));
                const scheduled = formatRoutineScheduleTime(
                  routine.cadence?.run_at ?? routine.next_run_at,
                );
                return (
                  <li
                    className="flex items-center justify-between gap-2 text-xs text-app-muted"
                    key={routine.id}
                  >
                    <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                      {title}
                    </span>
                    {scheduled ? (
                      <span className="shrink-0 tabular-nums">{scheduled}</span>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </section>
        ) : null}

        {!online ? (
          <p className="text-xs text-app-danger" role="alert">
            {t(cleanupMessages.offline)}
          </p>
        ) : null}
        {error ? (
          <p className="text-xs text-app-danger" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </ModalDialog>
  );
}
