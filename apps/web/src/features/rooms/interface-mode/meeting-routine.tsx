import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { commonMessages } from "@/i18n/common.messages";
import { Button } from "@/components/ui/button";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActorRef,
  TeamHubScheduledRoutine,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import {
  roomRoutinesQueryKey,
  roomRoutinesQueryOptions,
} from "../room-queries";
import { RoutineDialog } from "../task-sidebar/routine-dialog";
import {
  cadenceLabel,
  isScheduled,
  isEditableRoutine,
} from "../task-sidebar/routine-cadence";
import { modeMessages as m } from "./mode.messages";

export function MeetingRoutine({
  accountId,
  roomId,
  tenantId,
  roomName,
  agent,
  suggest = true,
  busy = false,
}: {
  suggest?: boolean;
  busy?: boolean;
  accountId: string;
  roomId: string;
  tenantId: string;
  roomName: string;
  agent: TeamHubActorRef;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const cache = useQueryClient();
  // Only keep the link locally. The server owns the schedule and instructions.
  const key =
    "linger.meeting-routine.v1:" +
    [accountId, tenantId, roomId].map(encodeURIComponent).join(":");
  const dismissKey = key + ":dismissed";
  const [dismissed, setDismissed] = useState(() => {
    try {
      return localStorage.getItem(dismissKey) === "1";
    } catch {
      return false;
    }
  });
  function dismiss() {
    setDismissed(true);
    try {
      localStorage.setItem(dismissKey, "1");
    } catch {
      // Keep the dismissal for this visit.
    }
  }
  const [editing, setEditing] = useState<{
    routine?: TeamHubScheduledRoutine;
  }>();
  const [savedId, setSavedId] = useState(() => {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  });
  const query = useQuery({
    ...roomRoutinesQueryOptions(client, tenantId, roomId),
    enabled: Boolean(savedId),
  });
  const routine = query.data?.items
    .filter(isScheduled)
    .find((item) => item.id === savedId && isEditableRoutine(item));
  const summary = routine
    ? t(m.summary, {
        name: routine.name,
        when: cadenceLabel(routine.cadence, t),
      })
    : "";
  if (!editing && (busy || (!routine && (!suggest || dismissed)))) return null;
  return (
    <div className="mb-1 flex min-w-0 items-center justify-end gap-2 text-xs text-app-muted">
      {routine && (
        <span className="truncate" title={summary}>
          {routine.enabled ? summary : t(m.paused, { summary })}
        </span>
      )}
      <Button
        size="compact"
        tone="ghost"
        disabled={Boolean(savedId && query.isLoading)}
        onClick={() => setEditing({ routine })}
      >
        {t(routine ? m.manage : m.schedule)}
      </Button>
      {!routine && (
        <Button size="compact" tone="ghost" onClick={dismiss}>
          {t(commonMessages.close)}
        </Button>
      )}
      {editing && (
        <RoutineDialog
          client={client}
          key={`${roomId}:${editing.routine?.id ?? "new"}`}
          meetingRoom={roomName}
          mentionActorId={agent.id}
          mentionOptions={[agent]}
          roomId={roomId}
          routine={editing.routine}
          tenantId={tenantId}
          onClose={() => setEditing(undefined)}
          onSaved={async (next) => {
            setEditing(undefined);
            if (next && isScheduled(next)) {
              setSavedId(next.id);
              try {
                localStorage.setItem(key, next.id);
              } catch {
                /* Session only. */
              }
            }
            await cache.invalidateQueries({
              queryKey: roomRoutinesQueryKey(tenantId, roomId),
            });
          }}
        />
      )}
    </div>
  );
}
