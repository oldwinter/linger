import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Archive02Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  Copy01Icon,
  Delete02Icon,
  LogsIcon,
  PencilEdit01Icon,
  PlusSignIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  SettingsGroup,
  SettingsRow,
  SettingsRowText,
} from "@/components/ui/settings-group";
import { StatusPill } from "@/components/ui/status-pill";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import { type TeamHubClient } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActorRef,
  TeamHubRoutine,
  TeamHubScheduledRoutine,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { uxA11yW2Messages as uxa } from "@/i18n/ux-a11y-w2.messages";
import { compactAriaTarget } from "@/lib/aria-target";

import { connectedAppDisplayName } from "../cards/connected-app-names";

import {
  invalidateRoutineQueries,
  roomRoutinesQueryOptions,
  tenantAgentsQueryOptions,
} from "../room-queries";
import {
  cadenceLabel,
  dayHeading,
  describeCronExpression,
  formatEventRuleChip,
  formatTimeOfDay,
  formatWhen,
  isCompletedOneShotRoutine,
  isEditableRoutine,
  isInspectableRoutine,
  isScheduled,
  routineEventRules,
  sanitizeExternalTargetDisplay,
  waitEventSourceLabel,
} from "./routine-cadence";
import { laterTodayRunAt } from "./later-today";
import {
  joinedRoutineInstruction,
  routinesInTheSameMinute,
  type SameMinuteRoutines,
} from "./routine-same-minute";
import { EventUpgradeAdvisorCard as SidebarEventUpgradeAdvisorCard } from "@/features/routines/event-upgrade-advisor-card";
import { RoutineRunsDrawer } from "@/features/routines/routine-runs-drawer";
import { useInterfaceMode } from "../interface-mode/workspace-context";
import { RoutineDialog } from "./routine-dialog";
import { deleteRoomRoutine } from "./routine-mutations";
import { PanelLoading } from "./panel-loading";
import { RoutineUndoToast } from "./routine-undo-toast";
import { routinesMessages as m } from "./routines.messages";

/** Routines in a Room (optionally scoped to one Agent), laid out by next run. */
export function RemindersPanel({
  agentActorId,
  hidden = false,
  includeMessageOnly = false,
  mentionOptions,
  roomArchived = false,
  roomId,
  tenantId,
}: {
  /** Lists routines this Agent created or is mentioned by; new ones mention it. */
  agentActorId?: string;
  hidden?: boolean;
  /** In a 1:1 DM with an Agent, keep message-only routines visible too. */
  includeMessageOnly?: boolean;
  mentionOptions: TeamHubActorRef[];
  /** Whether the parent Room is archived (Routines are paused and read-only). */
  roomArchived?: boolean;
  roomId: string;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const listQuery = useQuery(
    roomRoutinesQueryOptions(client, tenantId, roomId),
  );
  const [openId, setOpenId] = useState<string | null>(null);
  const [createSessionKey, setCreateSessionKey] = useState(0);
  const [historyRoutine, setHistoryRoutine] = useState<TeamHubRoutine | null>(
    null,
  );
  const routines = (
    Array.isArray(listQuery.data?.items) ? listQuery.data.items : []
  )
    .filter(
      (item): item is TeamHubRoutine =>
        Boolean(item) && typeof item === "object",
    )
    .filter(
      (item) =>
        !agentActorId ||
        (isScheduled(item) &&
          (item.created_by_actor_id === agentActorId ||
            item.mention_actor_id === agentActorId ||
            (includeMessageOnly && !item.mention_actor_id))),
    );
  const open =
    openId && openId !== "new"
      ? routines
          .filter(isScheduled)
          .find((item) => item.id === openId && isEditableRoutine(item))
      : undefined;

  return (
    <section
      aria-label={t(m.routines)}
      className="workspace-scrollbar flex h-full min-h-0 flex-col overflow-y-auto [scrollbar-gutter:stable_both-edges]"
      data-testid="panel-routines"
      hidden={hidden || undefined}
      inert={hidden || undefined}
    >
      <RoutineAgenda
        agentActorId={agentActorId}
        client={client}
        failed={listQuery.isError}
        loading={listQuery.isPending}
        mentionOptions={mentionOptions}
        onRetry={() => void listQuery.refetch()}
        roomArchived={roomArchived}
        routines={routines}
        tenantId={tenantId}
        onCreate={() => {
          if (!roomArchived) {
            setCreateSessionKey((n) => n + 1);
            setOpenId("new");
          }
        }}
        onOpen={setOpenId}
        onOpenHistory={setHistoryRoutine}
      />
      {openId === "new" || open ? (
        <RoutineDialog
          agentScoped={Boolean(agentActorId)}
          client={client}
          createSessionKey={openId === "new" ? createSessionKey : undefined}
          key={`${roomId}:${openId === "new" ? `new:${createSessionKey}` : (open?.id ?? "")}`}
          mentionActorId={agentActorId}
          mentionOptions={mentionOptions.filter(
            (actor) => actor.kind === "agent",
          )}
          routine={open}
          roomId={roomId}
          tenantId={tenantId}
          onClose={() => setOpenId(null)}
          onSaved={async () => {
            await invalidateRoutineQueries(queryClient, tenantId, roomId);
            setOpenId(null);
          }}
        />
      ) : null}
      {historyRoutine ? (
        <RoutineRunsDrawer
          client={client}
          onClose={() => setHistoryRoutine(null)}
          roomArchived={roomArchived}
          routine={historyRoutine}
          tenantId={tenantId}
        />
      ) : null}
    </section>
  );
}

// A one-shot or event-wait Routine past its time (or matched early by an event)
// is done and cannot run again; one paused before its time can still be turned back on.
function isDone(routine: TeamHubScheduledRoutine) {
  return isCompletedOneShotRoutine(routine, Date.now());
}

function runTime(routine: TeamHubScheduledRoutine) {
  return Date.parse(routine.next_run_at ?? routine.cadence.run_at ?? "");
}

function RoutineAgenda({
  agentActorId,
  client,
  failed,
  loading,
  mentionOptions,
  onCreate,
  onOpen,
  onOpenHistory,
  onRetry,
  roomArchived = false,
  routines,
  tenantId,
}: {
  agentActorId?: string;
  client: TeamHubClient;
  failed: boolean;
  loading: boolean;
  mentionOptions: TeamHubActorRef[];
  onCreate: () => void;
  onOpen: (id: string) => void;
  onOpenHistory: (routine: TeamHubRoutine) => void;
  onRetry: () => void;
  roomArchived?: boolean;
  routines: TeamHubRoutine[];
  tenantId: string;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  const [showDone, setShowDone] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  // The Routine as the last pause or enable left it, offered for undo for a
  // few seconds.
  const [offer, setOffer] = useState<{
    routine: TeamHubRoutine;
    secondsLeft: number;
  } | null>(null);
  const completed = useInterfaceMode()?.completed;
  const undoingRef = useRef(false);
  const mergingRef = useRef(false);
  const undo = useMutation({
    mutationFn: (routine: TeamHubRoutine) =>
      teamHubData(
        client.api.PATCH("/v0/routines/{routineId}", {
          params: { path: { routineId: routine.id } },
          body: {
            expected_revision: routine.revision,
            enabled: !routine.enabled,
          },
        }),
      ),
    onSettled: () => {
      undoingRef.current = false;
    },
    onSuccess: async (routine) => {
      completed?.("routines", routine.id + ":" + routine.revision);
      setOffer(null);
      await invalidateRoutineQueries(queryClient, tenantId, routine.room_id);
    },
  });
  const [dismissedMergeKeys, setDismissedMergeKeys] = useState<string[]>([]);
  const enabled = routines.filter(
    (routine): routine is TeamHubScheduledRoutine =>
      isScheduled(routine) && routine.enabled && Boolean(routine.next_run_at),
  );
  const mergeCandidate = routinesInTheSameMinute(enabled);
  const mergeCandidateKey = mergeCandidate
    ? `${mergeCandidate.keep.id}:${mergeCandidate.drop.map((routine) => routine.id).join(",")}`
    : null;
  const showMergeNotice =
    !roomArchived &&
    mergeCandidate !== undefined &&
    mergeCandidateKey !== null &&
    !dismissedMergeKeys.includes(mergeCandidateKey);
  const mergeRoutines = useMutation({
    mutationFn: async (group: SameMinuteRoutines) => {
      const instruction = joinedRoutineInstruction(group.keep, group.drop);
      if (instruction !== group.keep.instruction.trim()) {
        await teamHubData(
          client.api.PATCH("/v0/routines/{routineId}", {
            params: { path: { routineId: group.keep.id } },
            body: {
              expected_revision: group.keep.revision,
              instruction,
            },
          }),
        );
      }
      for (const extra of group.drop) {
        await teamHubDone(
          client.api.DELETE("/v0/routines/{routineId}", {
            params: {
              path: { routineId: extra.id },
              query: { expected_revision: extra.revision },
            },
          }),
        );
      }
    },
    onMutate: () => setActionError(null),
    onError: (cause) =>
      setActionError(
        cause instanceof Error && cause.message
          ? cause.message
          : t(m.mergeFailed),
      ),
    onSuccess: (_, group) =>
      completed?.(
        "routines",
        "merge:" + group.keep.id + ":" + group.keep.revision,
      ),
    onSettled: async (_data, _error, group) => {
      mergingRef.current = false;
      await invalidateRoutineQueries(queryClient, tenantId, group.keep.room_id);
    },
  });
  useEffect(() => {
    // Hold the countdown while an undo is in flight, so its failure shows.
    if (!offer || undo.isPending) return;
    const timer = window.setTimeout(
      () =>
        setOffer((current) =>
          current && current.secondsLeft > 1
            ? { ...current, secondsLeft: current.secondsLeft - 1 }
            : null,
        ),
      1000,
    );
    return () => window.clearTimeout(timer);
  }, [offer, undo.isPending]);
  if (loading) {
    return <PanelLoading label={t(m.loading)} />;
  }
  if (failed) {
    return (
      <div
        className="flex items-center justify-between gap-3 px-4 py-6"
        role="alert"
      >
        <p className="text-sm text-destructive">{t(m.loadFailed)}</p>
        <Button onClick={onRetry} size="compact" tone="secondary" type="button">
          {t(commonMessages.retry)}
        </Button>
      </div>
    );
  }
  const onToggled = (routine: TeamHubRoutine) => {
    setActionError(null);
    undo.reset();
    setOffer({ routine, secondsLeft: UNDO_SECONDS });
  };
  const onDeleted = (routineId: string) => {
    setActionError(null);
    setOffer((current) => (current?.routine.id === routineId ? null : current));
  };
  const scheduled = routines.filter(isScheduled);
  const listeners = routines.filter((routine) => !isScheduled(routine));
  const reminders = scheduled.filter(
    (routine) => routine.enabled && routine.cadence.kind === "once",
  );
  const eventWaits = scheduled
    .filter(
      (routine) => routine.enabled && routine.cadence.kind === "once_wait",
    )
    .sort(
      (a, b) =>
        Date.parse(a.cadence.run_at ?? a.next_run_at ?? "9999") -
        Date.parse(b.cadence.run_at ?? b.next_run_at ?? "9999"),
    );
  const eventListeners = scheduled.filter(
    (routine) => routine.enabled && routine.cadence.kind === "event_listener",
  );
  const recurring = scheduled
    .filter(
      (routine) =>
        routine.enabled &&
        routine.cadence.kind !== "once" &&
        routine.cadence.kind !== "once_wait" &&
        routine.cadence.kind !== "event_listener",
    )
    .sort(
      (a, b) =>
        Date.parse(a.next_run_at ?? "9999") -
        Date.parse(b.next_run_at ?? "9999"),
    );
  const paused = scheduled.filter(
    (routine) => !routine.enabled && !isDone(routine),
  );
  const done = scheduled.filter(isDone);
  const upcoming = [...reminders].sort((a, b) => {
    const left = runTime(a);
    const right = runTime(b);
    const safeLeft = Number.isFinite(left) ? left : Number.POSITIVE_INFINITY;
    const safeRight = Number.isFinite(right) ? right : Number.POSITIVE_INFINITY;
    return safeLeft - safeRight;
  });
  const upgradeCandidate = !roomArchived
    ? routines.find(
        (routine) =>
          routine != null &&
          routine.enabled &&
          routine.event_upgrade_suggestion != null,
      )
    : undefined;
  const rowProps = {
    agentActorId,
    client,
    mentionOptions,
    onDeleteError: setActionError,
    onDeleted,
    onOpenHistory,
    onToggleError: setActionError,
    onToggled,
    roomArchived,
    tenantId,
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-5 pt-4 pb-6 font-(family-name:--app-room-font)">
      {actionError ? (
        <p className="px-1.5 text-sm text-destructive" role="alert">
          {actionError}
        </p>
      ) : null}
      {roomArchived ? (
        <div
          className="mx-1.5 flex items-center gap-2 rounded-xl border border-app-border bg-app-surface-soft px-3 py-2 text-xs text-muted-foreground"
          data-testid="routines-room-archived-notice"
          role="status"
        >
          <Icon className="shrink-0" icon={Archive02Icon} size={14} />
          <span>{t(m.roomArchivedNotice)}</span>
        </div>
      ) : null}
      {upgradeCandidate ? (
        <div className="mx-1.5">
          <SidebarEventUpgradeAdvisorCard
            client={client}
            compact
            routine={upgradeCandidate}
            showTargetName
            tenantId={tenantId}
          />
        </div>
      ) : null}
      {showMergeNotice && mergeCandidate && mergeCandidateKey ? (
        <div
          className="mx-1.5 flex flex-col gap-2 rounded-xl border border-app-border bg-app-surface-soft px-3 py-2.5 text-xs text-foreground"
          role="status"
        >
          <p className="leading-5">
            {t(m.sameMinuteMergeNotice, {
              count: mergeCandidate.drop.length + 1,
              time: formatTimeOfDay(mergeCandidate.keep.next_run_at ?? ""),
            })}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              data-voice-risk="confirm"
              disabled={mergeRoutines.isPending}
              loading={mergeRoutines.isPending}
              onClick={() => {
                if (mergingRef.current || mergeRoutines.isPending) return;
                mergingRef.current = true;
                mergeRoutines.mutate(mergeCandidate);
              }}
              size="compact"
              tone="secondary"
              type="button"
            >
              {mergeRoutines.isPending
                ? t(m.mergingRoutines)
                : t(m.mergeRoutines)}
            </Button>
            <Button
              disabled={mergeRoutines.isPending}
              onClick={() =>
                setDismissedMergeKeys((current) =>
                  current.includes(mergeCandidateKey)
                    ? current
                    : [...current, mergeCandidateKey],
                )
              }
              size="compact"
              tone="ghost"
              type="button"
            >
              {t(m.dismissMergeNotice)}
            </Button>
          </div>
        </div>
      ) : null}
      {scheduled.length === 0 && listeners.length === 0 ? (
        <SettingsGroup ariaLabel={t(m.noRoutines)}>
          <SettingsRow icon={<Icon icon={Clock01Icon} size={16} />}>
            <span className="min-w-0 flex-1 py-1">
              <span className="block text-[14px] font-medium leading-[18px] text-foreground">
                {t(m.emptyTitle)}
              </span>
              <span className="mt-0.5 block text-xs leading-[17px] text-muted-foreground">
                {t(m.emptyBody)}
              </span>
            </span>
          </SettingsRow>
        </SettingsGroup>
      ) : null}
      {listeners.length > 0 ? (
        <SettingsGroup label={t(m.watching)}>
          <ul aria-label={t(m.appListeners)}>
            {listeners.map((routine) => (
              <ListenerRow
                client={client}
                key={routine.id}
                onOpenHistory={() => onOpenHistory(routine)}
                onToggleError={setActionError}
                routine={routine}
                tenantId={tenantId}
                onToggled={onToggled}
              />
            ))}
          </ul>
        </SettingsGroup>
      ) : null}
      {upcoming.length > 0 ? (
        <SettingsGroup label={t(m.upcoming)} meta={upcoming.length}>
          <ul>
            {upcoming.map((routine) => {
              const runTimestamp = runTime(routine);
              const runDate = Number.isFinite(runTimestamp)
                ? new Date(runTimestamp)
                : null;
              const { day, distance } = runDate
                ? dayHeading(runDate, new Date(), t)
                : { day: "—", distance: "" };
              const time = runDate
                ? formatTimeOfDay(runDate.toISOString())
                : "";
              const detail = !runDate
                ? "—"
                : distance
                  ? t(m.upcomingDetailDistance, { day, time, distance })
                  : t(m.upcomingDetail, { day, time });
              return (
                <RoutineRow
                  {...rowProps}
                  detail={detail}
                  key={routine.id}
                  laterAt={
                    routine.cadence.kind === "once"
                      ? laterTodayRunAt(
                          new Date(),
                          routine.next_run_at ?? routine.cadence.run_at ?? "",
                        )
                      : undefined
                  }
                  routine={routine}
                  onOpen={() => onOpen(routine.id)}
                />
              );
            })}
          </ul>
        </SettingsGroup>
      ) : null}
      {eventListeners.length > 0 ? (
        <SettingsGroup label={t(m.eventListeners)} meta={eventListeners.length}>
          <ul>
            {eventListeners.map((routine) => (
              <RoutineRow
                {...rowProps}
                detail={cadenceLabel(routine.cadence, t)}
                key={routine.id}
                routine={routine}
                onOpen={() => onOpen(routine.id)}
              />
            ))}
          </ul>
        </SettingsGroup>
      ) : null}
      {eventWaits.length > 0 ? (
        <SettingsGroup label={t(m.waitingForEvent)} meta={eventWaits.length}>
          <ul>
            {eventWaits.map((routine) => (
              <RoutineRow
                {...rowProps}
                detail={cadenceLabel(routine.cadence, t)}
                key={routine.id}
                routine={routine}
                onOpen={() => onOpen(routine.id)}
              />
            ))}
          </ul>
        </SettingsGroup>
      ) : null}
      {recurring.length > 0 ? (
        <SettingsGroup label={t(m.recurring)} meta={recurring.length}>
          <ul>
            {recurring.map((routine) => (
              <RoutineRow
                {...rowProps}
                detail={cadenceLabel(routine.cadence, t)}
                key={routine.id}
                routine={routine}
                onOpen={() => onOpen(routine.id)}
              />
            ))}
          </ul>
        </SettingsGroup>
      ) : null}
      {paused.length > 0 ? (
        <SettingsGroup label={t(m.paused)} meta={paused.length}>
          <ul>
            {paused.map((routine) => (
              <RoutineRow
                {...rowProps}
                detail={
                  routine.cadence.kind === "once"
                    ? formatWhen(routine.cadence.run_at ?? "")
                    : cadenceLabel(routine.cadence, t)
                }
                key={routine.id}
                routine={routine}
                onOpen={() => onOpen(routine.id)}
              />
            ))}
          </ul>
        </SettingsGroup>
      ) : null}
      {done.length > 0 ? (
        <section aria-label={t(m.done)}>
          <div className="px-1.5">
            <button
              aria-expanded={showDone}
              className="flex min-h-7 items-center gap-1.5 rounded-md px-1.5 text-xs font-medium text-muted-foreground transition-colors duration-150 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => setShowDone((current) => !current)}
              type="button"
            >
              {t(m.done)}
              <span className="tabular-nums text-muted-foreground/80">
                {done.length}
              </span>
              <Icon
                icon={showDone ? ArrowDown01Icon : ArrowRight01Icon}
                size={12}
              />
            </button>
          </div>
          {showDone ? (
            <SettingsGroup ariaLabel={t(m.doneRoutines)}>
              <ul>
                {done.map((routine) =>
                  isInspectableRoutine(routine) ? (
                    <RoutineRow
                      {...rowProps}
                      detail={cadenceLabel(routine.cadence, t)}
                      doneRow
                      key={routine.id}
                      routine={routine}
                      onOpen={() => onOpen(routine.id)}
                    />
                  ) : (
                    <li key={routine.id}>
                      <button
                        className="block w-full text-left transition-colors duration-150 hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:outline-none"
                        onClick={() => onOpen(routine.id)}
                        type="button"
                      >
                        <SettingsRow
                          icon={<Icon icon={CheckmarkCircle02Icon} size={16} />}
                        >
                          <SettingsRowText
                            description={formatWhen(
                              routine.cadence.run_at ?? "",
                            )}
                            muted
                            title={routine.name}
                          />
                        </SettingsRow>
                      </button>
                    </li>
                  ),
                )}
              </ul>
            </SettingsGroup>
          ) : null}
        </section>
      ) : null}
      <SettingsGroup>
        <button
          className="block w-full text-left transition-colors duration-150 hover:bg-app-hover focus-visible:bg-app-hover focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent"
          disabled={roomArchived}
          onClick={onCreate}
          type="button"
        >
          <SettingsRow icon={<Icon icon={PlusSignIcon} size={16} />}>
            <span className="flex-1 text-[14px] font-medium text-foreground">
              {t(m.newRoutine)}
            </span>
            <Icon
              className="text-muted-foreground/70"
              icon={ArrowRight01Icon}
              size={14}
            />
          </SettingsRow>
        </button>
      </SettingsGroup>
      {offer ? (
        <div className="sticky bottom-4 mt-auto px-1.5">
          <RoutineUndoToast
            failed={undo.isError}
            pending={undo.isPending}
            routine={offer.routine}
            secondsLeft={offer.secondsLeft}
            onUndo={() => {
              if (undoingRef.current || undo.isPending) return;
              undoingRef.current = true;
              undo.mutate(offer.routine);
            }}
          />
        </div>
      ) : null}
    </div>
  );
}

// Matches the 5s of .town-countdown-ring in globals.css.
const UNDO_SECONDS = 5;

interface ToggleProps {
  client: TeamHubClient;
  onToggleError: (message: string | null) => void;
  onToggled: (routine: TeamHubRoutine) => void;
  tenantId: string;
}

function RoutineRow({
  agentActorId,
  detail,
  doneRow = false,
  laterAt,
  mentionOptions,
  onDeleteError,
  onDeleted,
  onOpen,
  onOpenHistory,
  roomArchived = false,
  routine,
  ...toggle
}: ToggleProps & {
  agentActorId?: string;
  detail: string;
  doneRow?: boolean;
  laterAt?: Date;
  mentionOptions: TeamHubActorRef[];
  onDeleteError: (message: string | null) => void;
  onDeleted: (routineId: string) => void;
  onOpen: () => void;
  onOpenHistory: (routine: TeamHubRoutine) => void;
  roomArchived?: boolean;
  routine: TeamHubScheduledRoutine;
}) {
  const t = useT();
  const wakesOther = Boolean(
    routine.mention_actor_id && routine.mention_actor_id !== agentActorId,
  );
  const mentionTarget = wakesOther
    ? mentionOptions.find((actor) => actor.id === routine.mention_actor_id)
    : undefined;
  const agents = useQuery({
    ...tenantAgentsQueryOptions(toggle.client, toggle.tenantId),
    enabled: wakesOther && !mentionTarget,
  });
  const targetName =
    mentionTarget?.display_name ??
    agents.data?.items.find(
      (item) => item.actor.id === routine.mention_actor_id,
    )?.actor.display_name;
  // The Agent whose Info this is goes without saying; say who else wakes.
  const description = !routine.mention_actor_id
    ? t(m.detailMessageOnly, { detail })
    : !wakesOther
      ? detail
      : targetName
        ? t(m.detailWakes, { detail, name: targetName })
        : t(m.detailWakesAgent, { detail });
  if (isInspectableRoutine(routine)) {
    return (
      <InspectableRoutineRow
        description={description}
        doneRow={doneRow}
        onDeleteError={onDeleteError}
        onDeleted={onDeleted}
        onEdit={
          !roomArchived && !doneRow && isEditableRoutine(routine)
            ? onOpen
            : undefined
        }
        onOpenHistory={() => onOpenHistory(routine)}
        routine={routine}
        targetName={targetName}
        {...toggle}
      />
    );
  }
  if (!isEditableRoutine(routine)) {
    return (
      <li>
        <SettingsRow icon={<Icon icon={Clock01Icon} size={16} />}>
          <SettingsRowText
            description={description}
            muted={!routine.enabled}
            title={routine.name}
          />
          <div className="flex shrink-0 items-center gap-2">
            <RoutineHistoryButton
              onClick={() => onOpenHistory(routine)}
              routineId={routine.id}
              routineName={routine.name}
            />
            <RoutineDeleteButton
              client={toggle.client}
              onDeleted={() => onDeleted(routine.id)}
              onError={onDeleteError}
              routine={routine}
              tenantId={toggle.tenantId}
            />
            <RoutineSwitch routine={routine} {...toggle} />
          </div>
        </SettingsRow>
      </li>
    );
  }
  return (
    <li className="group transition-colors duration-150 hover:bg-app-hover/50">
      <SettingsRow icon={<Icon icon={Clock01Icon} size={16} />}>
        <button
          className="-my-1 flex min-w-0 flex-1 rounded-md py-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={onOpen}
          type="button"
        >
          <SettingsRowText
            description={description}
            muted={!routine.enabled}
            title={routine.name}
          />
        </button>
        <div className="flex shrink-0 items-center gap-1.5">
          {laterAt ? (
            <LaterTodayButton laterAt={laterAt} routine={routine} {...toggle} />
          ) : null}
          <RoutineHistoryButton
            onClick={() => onOpenHistory(routine)}
            routineId={routine.id}
            routineName={routine.name}
          />
          <RoutineSwitch routine={routine} {...toggle} />
        </div>
      </SettingsRow>
    </li>
  );
}

export function formatFireStatus(
  status: NonNullable<TeamHubRoutine["last_fire_status"]>,
  t: ReturnType<typeof useT>,
): string {
  switch (status) {
    case "fired":
      return t(m.fireStatusFired);
    case "skipped_precheck":
      return t(m.fireStatusSkippedPrecheck);
    case "skipped_overlap":
      return t(m.fireStatusSkippedOverlap);
    case "skipped_inactive":
      return t(m.fireStatusSkippedInactive);
    case "skipped_missed_grace":
      return t(m.fireStatusSkippedMissedGrace);
    case "skipped_closed":
      return t(m.fireStatusSkippedClosed);
    case "skipped_quiet":
      return t(m.fireStatusSkippedQuiet);
    case "failed_missing_source":
      return t(m.fireStatusFailedMissingSource);
    case "event_triggered":
      return t(m.fireStatusEventTriggered);
    case "deadline_triggered":
      return t(m.fireStatusDeadlineTriggered);
    case "rrule_completed":
      return t(m.fireStatusRruleCompleted);
    default:
      return String(status);
  }
}

function RoutineHistoryButton({
  onClick,
  routineId,
  routineName,
}: {
  onClick: () => void;
  routineId: string;
  routineName?: string;
}) {
  const t = useT();
  const safeName = compactAriaTarget(routineName);
  return (
    <button
      aria-label={
        safeName
          ? t(uxa.viewRoutineHistoryTarget, { name: safeName })
          : t(m.historyAction)
      }
      className="flex size-7 shrink-0 items-center justify-center rounded-md text-app-muted transition-[background-color,color,transform] duration-150 hover:bg-app-hover hover:text-app-ink active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
      data-icon="logs"
      data-testid={`room-routine-history-${routineId}`}
      onClick={onClick}
      title={t(m.historyAction)}
      type="button"
    >
      <Icon icon={LogsIcon} size={14} />
    </button>
  );
}

/**
 * Expandable row for `cron` and `once_wait` routines: shows a clear cadence
 * badge and toggles an inline inspection drawer with full schedule, trigger,
 * quiet wake/precheck metadata, copyable cron expression, and lifecycle controls.
 */
function InspectableRoutineRow({
  description,
  doneRow,
  onDeleteError,
  onDeleted,
  onEdit,
  onOpenHistory,
  routine,
  targetName,
  ...toggle
}: ToggleProps & {
  description: string;
  doneRow: boolean;
  onDeleteError: (message: string | null) => void;
  onDeleted: (routineId: string) => void;
  onEdit?: () => void;
  onOpenHistory: () => void;
  routine: TeamHubScheduledRoutine;
  targetName?: string;
}) {
  const t = useT();
  const detailsId = useId();
  const [expanded, setExpanded] = useState(false);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">(
    "idle",
  );
  useEffect(() => {
    if (copyState === "idle") return;
    const timer = window.setTimeout(() => setCopyState("idle"), 2_000);
    return () => window.clearTimeout(timer);
  }, [copyState]);

  const isCron = routine.cadence.kind === "cron";
  const isRrule = routine.cadence.kind === "rrule";
  const isEventListener = routine.cadence.kind === "event_listener";
  const eventRules = isEventListener ? routineEventRules(routine.cadence) : [];
  const cronExpression = routine.cadence.cron_expression ?? "* * * * *";
  const readableCron = isCron
    ? describeCronExpression(routine.cadence.cron_expression, t)
    : null;
  const wakeMode = routine.precheck_command
    ? t(m.wakeModePrecheck)
    : !routine.mention_actor_id
      ? t(m.wakeModeMessageOnly)
      : targetName
        ? t(m.wakeModeAgent, { name: targetName })
        : t(m.wakeModeAnyAgent);

  const handleCopyCron = async () => {
    try {
      await navigator.clipboard.writeText(cronExpression);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
  };

  return (
    <li className="group transition-colors duration-150 hover:bg-app-hover/50">
      <div className="flex items-start gap-2.5 pl-3.5 pr-3.5 py-2.5">
        <span
          aria-hidden="true"
          className="mt-0.5 flex w-5 shrink-0 items-center justify-center text-app-muted"
        >
          <Icon
            icon={doneRow ? CheckmarkCircle02Icon : Clock01Icon}
            size={16}
          />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <div className="flex min-w-0 items-start gap-2">
            <button
              aria-controls={detailsId}
              aria-expanded={expanded}
              className="-my-0.5 flex min-w-0 flex-1 items-start gap-1.5 rounded-md py-0.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => setExpanded((current) => !current)}
              type="button"
            >
              <span className="min-w-0 flex-1">
                <span
                  className={`line-clamp-2 text-sm font-medium leading-5 ${
                    !routine.enabled ? "text-app-muted" : "text-app-ink"
                  }`}
                >
                  {routine.name}
                </span>
                <span className="mt-0.5 block truncate text-xs leading-4 text-app-muted">
                  {description}
                </span>
              </span>
              <Icon
                className="mt-1 shrink-0 text-app-muted"
                icon={expanded ? ArrowDown01Icon : ArrowRight01Icon}
                size={13}
              />
            </button>
            {!doneRow ? <RoutineSwitch routine={routine} {...toggle} /> : null}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
            <span className="flex min-w-0 flex-wrap items-center gap-1.5">
              <StatusPill tone={isCron || isRrule ? "neutral" : "info"}>
                {t(
                  isCron
                    ? m.badgeCron
                    : isRrule
                      ? m.badgeRrule
                      : isEventListener
                        ? m.badgeEventListener
                        : m.badgeEventWait,
                )}
              </StatusPill>
              {routine.results_to_mode === "external_channel" ||
              routine.results_to_mode === "linear_issue" ? (
                <StatusPill tone="info">
                  {sanitizeExternalTargetDisplay(
                    routine.results_to_target,
                    routine.results_to_mode,
                  ) ||
                    t(
                      routine.results_to_mode === "linear_issue"
                        ? m.resultsToLinearIssue
                        : m.resultsToExternalChannel,
                    )}
                </StatusPill>
              ) : null}
            </span>
            <div className="ml-auto flex shrink-0 items-center gap-0.5">
              <RoutineHistoryButton
                onClick={onOpenHistory}
                routineId={routine.id}
                routineName={routine.name}
              />
              {onEdit ? (
                <button
                  aria-label={
                    compactAriaTarget(routine.name)
                      ? t(uxa.editRoutineTarget, {
                          name: compactAriaTarget(routine.name),
                        })
                      : t(m.editRoutine)
                  }
                  className="flex size-7 shrink-0 items-center justify-center rounded-md text-app-muted transition-[background-color,color,transform] duration-150 hover:bg-app-hover hover:text-app-ink active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
                  onClick={onEdit}
                  title={t(m.editRoutine)}
                  type="button"
                >
                  <Icon icon={PencilEdit01Icon} size={14} />
                </button>
              ) : null}
              <RoutineDeleteButton
                client={toggle.client}
                onDeleted={() => onDeleted(routine.id)}
                onError={onDeleteError}
                routine={routine}
                tenantId={toggle.tenantId}
              />
            </div>
          </div>
        </div>
      </div>

      {expanded ? (
        <div
          className="space-y-2.5 border-t border-border/60 bg-app-surface-soft/50 px-4 py-3 text-xs"
          id={detailsId}
        >
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2">
            {isCron ? (
              <>
                <dt className="text-muted-foreground">
                  {t(m.detailCronExpression)}
                </dt>
                <dd className="flex flex-wrap items-center gap-2">
                  <code className="rounded bg-card px-1.5 py-0.5 font-mono text-[11px] text-foreground ring-1 ring-border">
                    {cronExpression}
                  </code>
                  <button
                    aria-label={
                      compactAriaTarget(routine.name)
                        ? t(uxa.copyCronTarget, {
                            name: compactAriaTarget(routine.name),
                          })
                        : t(m.copyCronExpression)
                    }
                    className="inline-flex min-h-6 items-center gap-1 rounded-md border border-border bg-card px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => void handleCopyCron()}
                    type="button"
                  >
                    <Icon
                      icon={copyState === "copied" ? Tick02Icon : Copy01Icon}
                      size={12}
                    />
                    <span>
                      {copyState === "copied"
                        ? t(commonMessages.copied)
                        : copyState === "failed"
                          ? t(commonMessages.copyFailed)
                          : t(commonMessages.copy)}
                    </span>
                  </button>
                </dd>
                {readableCron ? (
                  <>
                    <dt className="text-muted-foreground">
                      {t(m.detailSchedule)}
                    </dt>
                    <dd className="font-medium text-foreground">
                      {readableCron}
                    </dd>
                  </>
                ) : null}
              </>
            ) : isRrule ? (
              <>
                <dt className="text-muted-foreground">{t(m.detailRrule)}</dt>
                <dd className="min-w-0 [overflow-wrap:anywhere]">
                  <code className="rounded bg-card px-1.5 py-0.5 font-mono text-[11px] text-foreground ring-1 ring-border">
                    {routine.cadence.rrule ?? ""}
                  </code>
                </dd>
              </>
            ) : isEventListener ? (
              <>
                <dt className="text-muted-foreground">
                  {t(m.detailEventRules)}
                </dt>
                <dd className="flex flex-wrap gap-1">
                  {eventRules.map((rule, index) => (
                    <span
                      className="rounded bg-card px-1.5 py-0.5 font-mono text-[11px] text-foreground ring-1 ring-border [overflow-wrap:anywhere]"
                      key={`${rule.source}.${rule.event}-${index}`}
                    >
                      {formatEventRuleChip(rule)}
                    </span>
                  ))}
                </dd>
              </>
            ) : (
              <>
                <dt className="text-muted-foreground">
                  {t(m.detailEventSource)}
                </dt>
                <dd className="font-medium text-foreground">
                  {waitEventSourceLabel(routine.cadence.wait_event_source, t)}
                </dd>
                {routine.cadence.wait_event_key ? (
                  <>
                    <dt className="text-muted-foreground">
                      {t(m.detailEventKey)}
                    </dt>
                    <dd className="min-w-0 [overflow-wrap:anywhere]">
                      <code className="rounded bg-card px-1.5 py-0.5 font-mono text-[11px] text-foreground ring-1 ring-border">
                        {routine.cadence.wait_event_key}
                      </code>
                    </dd>
                  </>
                ) : null}
                {routine.cadence.wait_event_kinds?.length ? (
                  <>
                    <dt className="text-muted-foreground">
                      {t(m.detailEventFilter)}
                    </dt>
                    <dd className="flex flex-wrap gap-1">
                      {routine.cadence.wait_event_kinds.map((kind) => (
                        <span
                          className="rounded bg-card px-1.5 py-0.5 font-mono text-[11px] text-foreground ring-1 ring-border"
                          key={kind}
                        >
                          {kind}
                        </span>
                      ))}
                    </dd>
                  </>
                ) : null}
                {routine.cadence.run_at ? (
                  <>
                    <dt className="text-muted-foreground">
                      {t(m.detailFallbackTime)}
                    </dt>
                    <dd className="font-medium text-foreground">
                      {formatWhen(routine.cadence.run_at)}
                    </dd>
                  </>
                ) : null}
              </>
            )}

            <dt className="text-muted-foreground">{t(m.detailTimezone)}</dt>
            <dd className="text-foreground">{routine.cadence.timezone}</dd>

            {routine.next_run_at ? (
              <>
                <dt className="text-muted-foreground">{t(m.detailNextRun)}</dt>
                <dd className="text-foreground">
                  {formatWhen(routine.next_run_at)}
                </dd>
              </>
            ) : null}

            <dt className="text-muted-foreground">{t(m.detailWakeMode)}</dt>
            <dd className="min-w-0 space-y-1 text-foreground">
              <span className="block font-medium">{wakeMode}</span>
              {routine.precheck_command ? (
                <code className="block break-all rounded bg-card px-1.5 py-1 font-mono text-[11px] text-app-body ring-1 ring-border">
                  {routine.precheck_command}
                </code>
              ) : null}
            </dd>

            {routine.model_override ? (
              <>
                <dt className="text-muted-foreground">
                  {t(m.detailModelOverride)}
                </dt>
                <dd className="font-mono text-[11px] text-foreground">
                  {routine.model_override}
                </dd>
              </>
            ) : null}

            {routine.last_fire_status || routine.last_fire_at ? (
              <>
                <dt className="text-muted-foreground">{t(m.detailLastRun)}</dt>
                <dd className="min-w-0 text-foreground [overflow-wrap:anywhere]">
                  {routine.last_fire_status
                    ? formatFireStatus(routine.last_fire_status, t)
                    : null}
                  {routine.last_fire_at
                    ? `${routine.last_fire_status ? " · " : ""}${formatWhen(routine.last_fire_at)}`
                    : null}
                  {routine.last_fire_detail
                    ? ` — ${routine.last_fire_detail}`
                    : null}
                </dd>
              </>
            ) : null}

            {routine.last_quiet_run_at ? (
              <>
                <dt className="text-muted-foreground">
                  {t(m.detailLastQuietRun)}
                </dt>
                <dd className="text-foreground">
                  {formatWhen(routine.last_quiet_run_at)}
                </dd>
              </>
            ) : null}

            <dt className="text-muted-foreground">{t(m.instruction)}</dt>
            <dd className="min-w-0 whitespace-pre-wrap leading-5 text-app-body [overflow-wrap:anywhere]">
              {routine.instruction}
            </dd>
          </dl>

          {!isEditableRoutine(routine) ? (
            <p className="text-[11px] text-muted-foreground">
              {t(m.agentManagedHint)}
            </p>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

function LaterTodayButton({
  client,
  laterAt,
  routine,
  tenantId,
}: Omit<ToggleProps, "onToggleError" | "onToggled"> & {
  laterAt: Date;
  routine: TeamHubScheduledRoutine;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  const [failed, setFailed] = useState(false);
  const holdingRef = useRef(false);
  const completed = useInterfaceMode()?.completed;
  const hold = useMutation({
    mutationFn: () =>
      teamHubData(
        client.api.PATCH("/v0/routines/{routineId}", {
          params: { path: { routineId: routine.id } },
          body: {
            expected_revision: routine.revision,
            cadence: {
              kind: "once",
              timezone: routine.cadence.timezone,
              run_at: laterAt.toISOString(),
            },
          },
        }),
      ),
    onSuccess: async (saved) => {
      completed?.("routines", saved.id + ":" + saved.revision);
      setFailed(false);
      await invalidateRoutineQueries(queryClient, tenantId, routine.room_id);
    },
    onError: () => setFailed(true),
    onSettled: () => {
      holdingRef.current = false;
    },
  });
  const safeName = compactAriaTarget(routine.name);
  return (
    <span className="flex shrink-0 flex-col items-end gap-1">
      <button
        aria-label={
          safeName
            ? t(uxa.holdReminderLaterTarget, { name: safeName })
            : undefined
        }
        className="rounded-md px-2 py-1 text-xs font-medium text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
        disabled={hold.isPending}
        onClick={() => {
          if (holdingRef.current || hold.isPending) return;
          holdingRef.current = true;
          hold.mutate();
        }}
        type="button"
      >
        {hold.isPending ? t(m.holdingReminder) : t(m.laterToday)}
      </button>
      {failed ? (
        <span className="text-xs text-destructive" role="alert">
          {t(m.couldNotHoldReminder)}
        </span>
      ) : null}
    </span>
  );
}

function RoutineDeleteButton({
  client,
  onDeleted,
  onError,
  routine,
  tenantId,
}: {
  client: TeamHubClient;
  onDeleted: () => void;
  onError: (message: string | null) => void;
  routine: TeamHubScheduledRoutine;
  tenantId: string;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  const [armed, setArmed] = useState(false);
  const deletingRef = useRef(false);
  const completed = useInterfaceMode()?.completed;
  const remove = useMutation({
    mutationFn: () => deleteRoomRoutine(client, routine),
    onMutate: () => onError(null),
    onSuccess: async () => {
      completed?.("routines", "delete:" + routine.id);
      setArmed(false);
      onDeleted();
      await invalidateRoutineQueries(queryClient, tenantId, routine.room_id);
    },
    onError: (cause) => {
      setArmed(false);
      onError(cause instanceof Error ? cause.message : t(m.deleteFailed));
    },
    onSettled: () => {
      deletingRef.current = false;
    },
  });
  const safeName = compactAriaTarget(routine.name);
  if (armed) {
    return (
      <div
        aria-label={t(m.confirmRoutineDeletion)}
        className="flex shrink-0 items-center gap-1.5"
        role="group"
      >
        <span className="text-xs font-medium text-foreground">
          {t(m.deleteQuestion)}
        </span>
        <Button
          aria-label={
            safeName
              ? t(uxa.confirmDeleteRoutineTarget, { name: safeName })
              : t(m.confirmDeleteRoutine)
          }
          data-voice-risk="never"
          disabled={remove.isPending}
          loading={remove.isPending}
          onClick={() => {
            if (deletingRef.current || remove.isPending) return;
            deletingRef.current = true;
            remove.mutate();
          }}
          size="compact"
          tone="danger"
          type="button"
        >
          {remove.isPending ? t(m.deleting) : t(m.confirmDelete)}
        </Button>
        <Button
          aria-label={
            safeName
              ? t(uxa.cancelDeleteRoutineTarget, { name: safeName })
              : undefined
          }
          disabled={remove.isPending}
          onClick={() => setArmed(false)}
          size="compact"
          tone="ghost"
          type="button"
        >
          {t(commonMessages.cancel)}
        </Button>
      </div>
    );
  }
  return (
    <button
      data-voice-risk="never"
      aria-label={
        safeName
          ? t(uxa.deleteRoutineTarget, { name: safeName })
          : t(m.deleteRoutine)
      }
      className="flex size-7 shrink-0 items-center justify-center rounded-md text-app-muted transition-[background-color,color,transform] duration-150 hover:bg-app-hover hover:text-destructive active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus disabled:opacity-50"
      disabled={remove.isPending}
      onClick={() => {
        onError(null);
        setArmed(true);
      }}
      title={t(m.deleteRoutine)}
      type="button"
    >
      <Icon icon={Delete02Icon} size={14} />
    </button>
  );
}

function ListenerRow({
  onOpenHistory,
  routine,
  ...toggle
}: ToggleProps & { onOpenHistory: () => void; routine: TeamHubRoutine }) {
  const t = useT();
  const app = connectedAppDisplayName(routine.listener?.app);
  return (
    <li>
      <SettingsRow
        icon={
          <span
            className={`size-2 rounded-full ${routine.enabled ? "bg-[var(--app-status-success-text)]" : "bg-input"}`}
          />
        }
      >
        <SettingsRowText
          description={routine.name}
          muted={!routine.enabled}
          title={t(routine.enabled ? m.watchingApp : m.notWatchingApp, { app })}
        />
        <RoutineHistoryButton
          onClick={onOpenHistory}
          routineId={routine.id}
          routineName={routine.name}
        />
        <RoutineSwitch routine={routine} {...toggle} />
      </SettingsRow>
    </li>
  );
}

function RoutineSwitch({
  client,
  onToggleError,
  onToggled,
  routine,
  tenantId,
}: ToggleProps & { routine: TeamHubRoutine }) {
  const t = useT();
  const queryClient = useQueryClient();
  const togglingRef = useRef(false);
  const completed = useInterfaceMode()?.completed;
  const toggle = useMutation({
    mutationFn: (enabled: boolean) =>
      teamHubData(
        client.api.PATCH("/v0/routines/{routineId}", {
          params: { path: { routineId: routine.id } },
          body: {
            expected_revision: routine.revision,
            enabled,
          },
        }),
      ),
    onMutate: () => onToggleError(null),
    onSuccess: async (saved) => {
      completed?.("routines", saved.id + ":" + saved.revision);
      onToggled(saved);
      await invalidateRoutineQueries(queryClient, tenantId, routine.room_id);
    },
    onError: (cause) =>
      onToggleError(
        cause instanceof Error && cause.message
          ? cause.message
          : t(m.updateFailed),
      ),
    onSettled: () => {
      togglingRef.current = false;
    },
  });
  const safeName = compactAriaTarget(routine.name);
  return (
    <button
      aria-checked={routine.enabled}
      aria-label={
        safeName
          ? t(
              routine.enabled
                ? uxa.pauseRoutineTarget
                : uxa.enableRoutineTarget,
              { name: safeName },
            )
          : t(routine.enabled ? m.pauseRoutine : m.enableRoutine)
      }
      className="group relative -my-2 -mr-1.5 inline-flex h-10 min-w-11 shrink-0 cursor-pointer items-center justify-center rounded-full focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50 md:h-9 md:min-w-11"
      disabled={toggle.isPending}
      onClick={() => {
        if (togglingRef.current || toggle.isPending) return;
        togglingRef.current = true;
        toggle.mutate(!routine.enabled);
      }}
      role="switch"
      type="button"
    >
      <span
        aria-hidden="true"
        className={`relative inline-flex h-4 w-7 items-center rounded-full shadow-sm transition-colors duration-150 group-focus-visible:ring-2 group-focus-visible:ring-ring group-focus-visible:ring-offset-2 group-focus-visible:ring-offset-card motion-reduce:transition-none ${routine.enabled ? "bg-primary" : "bg-input"}`}
      >
        <span
          className={`inline-block size-3 rounded-full bg-card shadow-sm transition-transform duration-150 motion-reduce:transition-none ${routine.enabled ? "translate-x-3.5" : "translate-x-0.5"}`}
        />
      </span>
    </button>
  );
}
