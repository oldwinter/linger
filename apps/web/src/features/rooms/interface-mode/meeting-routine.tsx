import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ArrowDown01Icon, Cancel01Icon } from "@hugeicons/core-free-icons";
import { ActionMenu } from "@/components/ui/action-menu";
import { Icon } from "@/components/ui/icon";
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
  onDismiss,
  suggest = true,
  busy = false,
}: {
  onDismiss?: () => void;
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
    onDismiss?.();
    try {
      localStorage.setItem(dismissKey, "1");
    } catch {
      // Keep the dismissal for this visit.
    }
  }
  const [editing, setEditing] = useState<{
    meeting?: boolean;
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
  const routine = (Array.isArray(query.data?.items) ? query.data.items : [])
    .filter(isScheduled)
    .find((item) => item.id === savedId && isEditableRoutine(item));
  const summary = routine
    ? t(m.summary, {
        name: routine.name,
        when: cadenceLabel(routine.cadence, t),
      })
    : "";
  if (
    !editing &&
    (busy ||
      (savedId && query.isLoading) ||
      (!routine && (!suggest || dismissed)))
  )
    return null;
  return (
    <div
      data-testid="automation-offer"
      className="room-readable mb-1 flex min-w-0 items-center gap-2 text-xs text-app-muted"
    >
      {routine && (
        <span className="truncate" title={summary}>
          {routine.enabled ? summary : t(m.paused, { summary })}
        </span>
      )}
      {routine ? (
        <Button
          data-voice-risk="never"
          size="compact"
          tone="ghost"
          onClick={() => setEditing({ routine })}
        >
          {t(m.manage)}
        </Button>
      ) : (
        <>
          <ActionMenu
            label={t(m.schedule)}
            data-voice-risk="never"
            buttonClassName="flex min-h-9 min-w-0 items-center gap-1 rounded-lg px-2 font-medium hover:bg-app-hover focus-visible:ring-2 focus-visible:ring-ring"
            placement="top-start"
            trigger={
              <>
                {t(m.schedule)}
                <Icon icon={ArrowDown01Icon} size={14} />
              </>
            }
            items={[
              {
                label: t(m.blankAutomation),
                voiceRisk: "never",
                onSelect: () => setEditing({}),
              },
              {
                label: t(m.routineName),
                voiceRisk: "never",
                onSelect: () => setEditing({ meeting: true }),
              },
            ]}
          />
          <Button
            aria-label={t(m.dismissAutomation)}
            title={t(m.dismissAutomation)}
            data-voice-risk="never"
            className="size-9 shrink-0"
            size="compact"
            tone="ghost"
            onClick={dismiss}
          >
            <Icon icon={Cancel01Icon} size={14} />
          </Button>
        </>
      )}
      {editing && (
        <RoutineDialog
          client={client}
          key={`${roomId}:${editing.routine?.id ?? "new"}`}
          meetingRoom={editing.meeting ? roomName : undefined}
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
